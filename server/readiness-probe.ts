import { scoutbookCheckoutEnabled } from "../lib/capabilities";
import { inspectCheckout, readCheckoutBlocker } from "./checkout-readiness";
import { catalogRecentlyAvailable } from "./catalog";
import { orderDatabasePool } from "./orders";
import { checkoutUpstream, relayCheckout } from "./checkout-upstream";
import { composedWorkerAccepting, conditionalWorkerAccepting, mixedWorkerAccepting, workerHealth, workerProtocolVersion } from "./worker-readiness";
import { matchesCheckoutRelease, releaseCommit, reportReadinessError } from "./readiness-observations";

export async function probeReadiness(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const version = releaseCommit();
  if (checkoutUpstream()) {
    try {
      const origin = await relayCheckout("/api/readiness", undefined, undefined, signal);
      if (!origin.ok) throw Error("The checkout origin did not return readiness.");
      const originReadiness = await origin.json();
      const { databaseReady, catalogFresh, dependencies, workerLive, workerQueueProgressAt, workerHeartbeatAt,
        testnetCheckoutBlocker, operatingCostConfigured } = originReadiness;
      const checkoutSha = releaseCommit(originReadiness.version ?? null);
      const versionMatches = matchesCheckoutRelease(originReadiness, workerProtocolVersion, version);
      const workerReady = versionMatches && originReadiness.workerReady?.testnet === true;
      const checkoutReady = workerReady && originReadiness.checkoutAvailable?.testnet === true && testnetCheckoutBlocker === null;
      const conditionalReady = checkoutReady && originReadiness.conditionalCheckoutAvailable?.testnet === true;
      const composedReady = checkoutReady && originReadiness.composedCheckoutAvailable?.testnet === true;
      const mixedReady = checkoutReady && originReadiness.mixedCheckoutAvailable?.testnet === true;
      return { databaseReady, catalogFresh, dependencies, workerReady: { testnet: workerReady, mainnet: false }, workerLive, workerQueueProgressAt,
        conditionalCheckoutAvailable: { testnet: conditionalReady, mainnet: false },
        composedCheckoutAvailable: { testnet: composedReady, mainnet: false },
        mixedCheckoutAvailable: { testnet: mixedReady, mainnet: false },
        scoutbookCheckoutAvailable: { testnet: scoutbookCheckoutEnabled() && mixedReady &&
          originReadiness.scoutbookCheckoutAvailable?.testnet === true, mainnet: false },
        workerHeartbeatAt, checkoutAvailable: { testnet: checkoutReady, mainnet: false },
        rhizoCheckoutAvailable: { testnet: checkoutReady && originReadiness.rhizoCheckoutAvailable?.testnet === true, mainnet: false },
        testnetCheckoutBlocker: checkoutReady ? null : readCheckoutBlocker(testnetCheckoutBlocker) ?? "worker",
        operatingCostConfigured: operatingCostConfigured === true, version, release: {
        webSha: version, checkoutSha,
        requiredWorkerProtocol: workerProtocolVersion,
        checkoutWorkerProtocol: originReadiness.release?.requiredWorkerProtocol ?? null,
        workerProtocols: originReadiness.release?.workerProtocols ?? [],
        acceptingWorkerShas: originReadiness.release?.acceptingWorkerShas ?? [],
      }, catalogAvailability: {
        testnet: originReadiness.catalogAvailability?.testnet === "observed" || catalogRecentlyAvailable("hedera:testnet") ? "observed" : "unknown",
        mainnet: originReadiness.catalogAvailability?.mainnet === "observed" || catalogRecentlyAvailable("hedera:mainnet") ? "observed" : "unknown",
      } };
    } catch (error) {
      signal?.throwIfAborted();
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
    signal?.throwIfAborted();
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
  signal?.throwIfAborted();
  const databaseReady = databaseState === "reachable";
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID;
  const health = databaseReady && seller ? await workerHealth(seller) : null;
  signal?.throwIfAborted();
  const checks = databaseReady && !checkoutUpstream() ? await inspectCheckout(false, health ?? undefined, signal) :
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
  return {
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
    composedCheckoutAvailable: { testnet: testnetBlocker === null && health !== null && composedWorkerAccepting(health), mainnet: false },
    mixedCheckoutAvailable: { testnet: testnetBlocker === null && health !== null && mixedWorkerAccepting(health), mainnet: false },
    scoutbookCheckoutAvailable: { testnet: scoutbookCheckoutEnabled() && testnetBlocker === null &&
      health !== null && mixedWorkerAccepting(health), mainnet: false },
    rhizoCheckoutAvailable: { testnet: testnetBlocker === null && health?.rhizoReady === true &&
      process.env.TASKROUTE_RHIZO_TESTNET === "true", mainnet: false },
    testnetCheckoutBlocker: testnetBlocker,
  };
}
