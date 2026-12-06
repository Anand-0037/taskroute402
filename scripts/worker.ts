import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { runSupplierWorkerOnce, workerWallet } from "../server/worker";
import { pruneUnusedQuotes, recoverStaleFulfillment, redactExpiredChatQuotes } from "../server/orders";
import { runRefundWorkerOnce } from "../server/refunds";
import { reportReadinessError } from "../server/readiness-observations";
import { publishWorkerHeartbeat, retireWorkerHeartbeat, runWorkerHeartbeat } from "../server/worker-readiness";
import { heartbeatIntervalMs, identityMirrorTimeoutMs, orderDbConnectTimeoutMs, orderDbQueryTimeoutMs,
  orderDbStatementTimeoutMs, workerIdleMs } from "../server/worker-timing";

const identityRecheckMs = 5 * 60_000;

async function checkDeployment(wallet: ReturnType<typeof workerWallet>, quoteId: string | undefined) {
  if (!quoteId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(quoteId)) {
    throw new Error("Pass an unpaid quote ID from the target web app to worker --check.");
  }
  if (!process.env.DATABASE_URL) throw new Error("Configure the worker database before running its deployment check.");

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL, max: 1,
    connectionTimeoutMillis: orderDbConnectTimeoutMs,
    statement_timeout: orderDbStatementTimeoutMs,
    query_timeout: orderDbQueryTimeoutMs,
  });
  try {
    const result = await pool.query(
      "SELECT 1 FROM taskroute_orders WHERE id=$1 AND pay_to=$2 AND status='quoted' AND expires_at>statement_timestamp()",
      [quoteId, wallet.account],
    ).catch(() => { throw new Error("The worker could not read orders from PostgreSQL."); });
    if (result.rowCount !== 1) {
      throw new Error("The worker cannot see that unexpired unpaid quote for its configured seller.");
    }
  } finally {
    await pool.end();
  }

  await verifyWorkerIdentity(wallet);
  console.info("Worker check passed: shared order database and Hedera testnet seller key match. No payment was signed or sent.");
}

async function verifyWorkerIdentity(wallet: ReturnType<typeof workerWallet>) {
  const response = await fetch("https://testnet.mirrornode.hedera.com/api/v1/accounts/" + wallet.account, {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(identityMirrorTimeoutMs),
  }).catch((error: unknown) => {
    reportReadinessError("worker-identity-mirror", error);
    return null;
  });
  if (response && !response.ok) reportReadinessError("worker-identity-mirror", { code: "HTTP_" + response.status });
  if (!response?.ok) throw new Error("Hedera testnet Mirror Node could not verify the seller account.");
  const account: { account?: unknown; deleted?: unknown; key?: { key?: unknown } } | null =
    await response.json().catch(() => null);
  if (account?.account !== wallet.account || account.deleted !== false ||
    typeof account.key?.key !== "string" || account.key.key.toLowerCase() !== wallet.key.publicKey.toStringRaw().toLowerCase()) {
    throw new Error("The worker key does not match the configured active testnet seller account.");
  }
}

async function main() {
  const wallet = workerWallet();
  const args = process.argv.slice(2);
  if (args[0] === "--check" && args.length === 2) return checkDeployment(wallet, args[1]);
  if (args.length && (args.length !== 1 || args[0] !== "--once")) {
    throw new Error("Usage: worker [--once | --check <unpaid-quote-id>]");
  }
  const once = args.includes("--once");
  const stop = new AbortController();
  let identityCheckedAt = 0;
  let identityCheck: Promise<void> | undefined;
  let heartbeat: Promise<void> | undefined;
  let retiring: Promise<void> | undefined;
  let queueHealthy = false;
  let queueProgress: number | null = null;
  const noteQueueProgress = () => { queueProgress = performance.now(); };
  let nextPromptCleanup = 0;
  const shutdown = () => {
    if (stop.signal.aborted) return;
    stop.abort();
    // Wait for a heartbeat already in flight, then withdraw while active work drains.
    if (heartbeat) retiring = heartbeat.then(() => retireWorkerHeartbeat(wallet.account)).catch(() => undefined);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  async function checkIdentity() {
    if (Date.now() - identityCheckedAt < identityRecheckMs) return;
    identityCheck ??= verifyWorkerIdentity(wallet)
      .then(() => { identityCheckedAt = Date.now(); })
      .finally(() => { identityCheck = undefined; });
    await identityCheck;
  }

  const pulse = async () => {
    const identityReady = await checkIdentity().then(() => true, () => false);
    if (stop.signal.aborted) return;
    await publishWorkerHeartbeat(wallet.account, {
      queueHealthy: queueHealthy && identityReady,
      queueProgressAgeMs: queueProgress === null ? null : Math.max(0, performance.now() - queueProgress),
    });
  };
  const pause = (ms: number) => delay(ms, undefined, { signal: stop.signal }).catch(() => undefined);
  try {
    do {
      try {
        await checkIdentity();
      } catch (error) {
        if (once) throw error;
        queueHealthy = false;
        console.error(error instanceof Error ? error.message : "Could not verify the testnet seller account.");
        await pause(5000);
        continue;
      }
      if (stop.signal.aborted) break;
      try {
        if (performance.now() >= nextPromptCleanup) {
          await redactExpiredChatQuotes(wallet.account);
          noteQueueProgress();
          await pruneUnusedQuotes(wallet.account);
          nextPromptCleanup = performance.now() + 60_000;
        }
        await recoverStaleFulfillment(wallet.account);
        noteQueueProgress();
        // A first successful queue read establishes that this worker shares the order database.
        if (!once && !heartbeat && !stop.signal.aborted) {
          queueHealthy = true;
          heartbeat = runWorkerHeartbeat(pulse, stop.signal, heartbeatIntervalMs,
            error => reportReadinessError("worker-heartbeat", error));
        }
        if (!stop.signal.aborted && await runSupplierWorkerOnce(wallet, noteQueueProgress)) console.info("Processed one confirmed testnet order.");
        noteQueueProgress();
        if (!stop.signal.aborted && await runRefundWorkerOnce(wallet, noteQueueProgress)) console.info("Processed one testnet refund or reconciliation.");
        noteQueueProgress();
        queueHealthy = true;
      } catch (error) {
        if (once) throw new Error("Could not process the testnet order. Check local order storage.");
        queueHealthy = false;
        reportReadinessError("worker-queue", error);
        await pause(4000);
      }
      if (!once && !stop.signal.aborted) await pause(workerIdleMs);
    } while (!once && !stop.signal.aborted);
  } finally {
    shutdown();
    await retiring;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The testnet worker could not start.");
  process.exitCode = 1;
});
