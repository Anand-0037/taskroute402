import { checkoutBlocker } from "@/server/checkout-readiness";
import { database } from "@/server/orders";

export const runtime = "nodejs";

export async function GET() {
  const coverage = { testnet: false, mainnet: false };
  let databaseReady = false;
  if (process.env.DATABASE_URL) {
    try {
      const rows = await (await database()).query<{ network: string }>(
        "SELECT network FROM taskroute_catalog_snapshots WHERE observed_at >= now() - interval '2 minutes'",
      );
      databaseReady = true;
      for (const { network } of rows.rows) {
        if (network === "hedera:testnet") coverage.testnet = true;
        if (network === "hedera:mainnet") coverage.mainnet = true;
      }
    } catch {
      // Hosting diagnostics stay out of the public response.
    }
  }
  const testnetBlocker = databaseReady ? await checkoutBlocker() : "configuration";
  const workerRunning = testnetBlocker !== "configuration" && testnetBlocker !== "worker";
  const sha = process.env.VERCEL_GIT_COMMIT_SHA ?? "";
  return Response.json({
    version: /^[0-9a-f]{40}$/i.test(sha) ? sha : null,
    databaseReady, catalogFresh: coverage,
    workerReady: { testnet: workerRunning, mainnet: false },
    checkoutAvailable: { testnet: testnetBlocker === null, mainnet: false },
    testnetCheckoutBlocker: testnetBlocker,
  }, { headers: { "Cache-Control": "no-store" } });
}
