import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { runSupplierWorkerOnce, workerWallet } from "../server/worker";
import { recoverStaleFulfillment } from "../server/orders";
import { runRefundWorkerOnce } from "../server/refunds";
import { publishWorkerHeartbeat } from "../server/worker-readiness";

const identityRecheckMs = 5 * 60_000;
const heartbeatIntervalMs = 10_000;

async function checkDeployment(wallet: ReturnType<typeof workerWallet>, quoteId: string | undefined) {
  if (!quoteId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(quoteId)) {
    throw new Error("Pass an unpaid quote ID from the target web app to worker --check.");
  }
  if (!process.env.DATABASE_URL) throw new Error("Configure the worker database before running its deployment check.");

  const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 4000, max: 1 });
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
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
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
  let stopping = false;
  let identityCheckedAt = 0;
  let lastHeartbeatAt = 0;
  process.once("SIGINT", () => { stopping = true; });
  process.once("SIGTERM", () => { stopping = true; });

  do {
    if (Date.now() - identityCheckedAt >= identityRecheckMs) {
      try {
        await verifyWorkerIdentity(wallet);
        identityCheckedAt = Date.now();
      } catch (error) {
        if (once) throw error;
        console.error(error instanceof Error ? error.message : "Could not verify the testnet seller account.");
        if (!stopping) await delay(5000);
        continue;
      }
    }
    try {
      await recoverStaleFulfillment(wallet.account);
      if (await runSupplierWorkerOnce(wallet)) console.info("Processed one confirmed testnet order.");
      if (!stopping && await runRefundWorkerOnce(wallet)) console.info("Processed one testnet refund or reconciliation.");
      // A one-shot worker will not be online to fulfill the next payment.
      if (!once && !stopping && Date.now() - lastHeartbeatAt >= heartbeatIntervalMs) {
        await publishWorkerHeartbeat(wallet.account);
        lastHeartbeatAt = Date.now();
      }
    } catch {
      if (once) throw new Error("Could not process the testnet order. Check local order storage.");
      console.error("Order storage could not complete the worker pass. Waiting before checking the queue again.");
      if (!stopping) await delay(4000);
    }
    if (!once && !stopping) await delay(2000);
  } while (!once && !stopping);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The testnet worker could not start.");
  process.exitCode = 1;
});
