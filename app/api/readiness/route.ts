import { inspectCheckout } from "@/server/checkout-readiness";
import { catalogRecentlyAvailable } from "@/server/catalog";
import { orderDatabasePool } from "@/server/orders";
import { checkoutUpstream, relayCheckout } from "@/server/checkout-upstream";
import { conditionalWorkerAccepting, workerHealth, workerProtocolVersion } from "@/server/worker-readiness";
import { releaseCommit, reportReadinessError } from "@/server/readiness-observations";

export const runtime = "nodejs";

export async function GET() {
  const version = releaseCommit();
  if (checkoutUpstream()) {
    try {
      const originReadiness = await (await relayCheckout("/api/readiness")).json();
      const { databaseReady, catalogFresh, dependencies, workerReady, workerLive, workerQueueProgressAt,
        workerHeartbeatAt, checkoutAvailable, rhizoCheckoutAvailable, testnetCheckoutBlocker, operatingCostConfigured } = originReadiness;
      const checkoutSha = releaseCommit(originReadiness.version ?? null);
      const conditionalReady = originReadiness.conditionalCheckoutAvailable?.testnet === true &&
        originReadiness.release?.requiredWorkerProtocol === workerProtocolVersion && version !== null && checkoutSha === version;
      return Response.json({ databaseReady, catalogFresh, dependencies, workerReady, workerLive, workerQueueProgressAt,
        conditionalCheckoutAvailable: { testnet: conditionalReady, mainnet: false },
        workerHeartbeatAt, checkoutAvailable, rhizoCheckoutAvailable, testnetCheckoutBlocker,
        operatingCostConfigured: operatingCostConfigured === true, version, release: {
        webSha: version, checkoutSha,
        requiredWorkerProtocol: workerProtocolVersion,
        checkoutWorkerProtocol: originReadiness.release?.requiredWorkerProtocol ?? null,
        workerProtocols: originReadiness.release?.workerProtocols ?? [],
        acceptingWorkerShas: originReadiness.release?.acceptingWorkerShas ?? [],
      }, catalogAvailability: {
        testnet: originReadiness.catalogAvailability?.testnet === "observed" || catalogRecentlyAvailable("hedera:testnet") ? "observed" : "unknown",
        mainnet: originReadiness.catalogAvailability?.mainnet === "observed" || catalogRecentlyAvailable("hedera:mainnet") ? "observed" : "unknown",
      } }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      reportReadinessError("checkout-origin", error);
    }
  }
  const coverage = { testnet: false, mainnet: false };
  let databaseState: "unconfigured" | "reachable" | "unreachable" = "unconfigured";
  let catalogStorage: "not_checked" | "readable" | "unavailable" = "not_checked";
  if (process.env.DATABASE_URL) {
    const pool = orderDatabasePool();
    try {
      await pool.query("SELECT 1");
      databaseState = "reachable";
    } catch (error) {
      reportReadinessError("database-connectivity", error);
      databaseState = "unreachable";
    }
    if (databaseState === "reachable") {
      try {
        const rows = await pool.query<{ network: string }>(
          "SELECT network FROM taskroute_catalog_snapshots WHERE observed_at BETWEEN now() - interval '1 minute' AND now()",
        );
        catalogStorage = "readable";
        for (const { network } of rows.rows) {
          if (network === "hedera:testnet") coverage.testnet = true;
          if (network === "hedera:mainnet") coverage.mainnet = true;
        }
      } catch (error) {
        catalogStorage = "unavailable";
        reportReadinessError("catalog-storage", error);
      }
    }
  }
  const databaseReady = databaseState === "reachable";
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID;
  const health = databaseReady && seller ? await workerHealth(seller) : null;
  const checks = databaseReady && !checkoutUpstream() ? await inspectCheckout(false, health ?? undefined) :
    { blocker: checkoutUpstream() ? "worker" : "configuration", reserve: "not_checked", facilitator: "not_checked" };
  const testnetBlocker = checks.blocker;
  let workerState = "not_checked";
  if (health) {
    if (!health.observed) workerState = "unverified";
    else if (health.accepting) workerState = "ready";
    else if (health.live) workerState = "stalled";
    else if (health.liveProtocols.length) workerState = "incompatible";
    else workerState = health.heartbeatAt ? "stale" : "missing";
  }
  return Response.json({
    version,
    operatingCostConfigured: /^\d{1,12}$/.test(process.env.TASKROUTE_JOB_COST_TINYBARS ?? ""),
    dependencies: { database: databaseState, catalogStorage, worker: workerState,
      sellerReserve: checks.reserve, facilitator: checks.facilitator },
    release: { webSha: version, checkoutSha: checkoutUpstream() ? null : version,
      requiredWorkerProtocol: workerProtocolVersion, checkoutWorkerProtocol: checkoutUpstream() ? null : workerProtocolVersion,
      workerProtocols: health?.liveProtocols ?? [], acceptingWorkerShas: health?.acceptingBuilds ?? [] },
    workerHeartbeatAt: { testnet: health?.heartbeatAt ?? null, mainnet: null },
    databaseReady, catalogFresh: coverage,
    catalogAvailability: {
      testnet: coverage.testnet || catalogRecentlyAvailable("hedera:testnet") ? "observed" : "unknown",
      mainnet: coverage.mainnet || catalogRecentlyAvailable("hedera:mainnet") ? "observed" : "unknown",
    },
    workerReady: { testnet: health?.accepting ?? false, mainnet: false },
    workerLive: { testnet: health?.live ?? false, mainnet: false },
    workerQueueProgressAt: { testnet: health?.queueProgressAt ?? null, mainnet: null },
    checkoutAvailable: { testnet: testnetBlocker === null, mainnet: false },
    conditionalCheckoutAvailable: { testnet: testnetBlocker === null && health !== null && conditionalWorkerAccepting(health), mainnet: false },
    rhizoCheckoutAvailable: { testnet: testnetBlocker === null && health?.rhizoReady === true &&
      process.env.TASKROUTE_RHIZO_TESTNET === "true", mainnet: false },
    testnetCheckoutBlocker: testnetBlocker,
  }, { headers: { "Cache-Control": "no-store" } });
}
