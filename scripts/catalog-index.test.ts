import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { refreshCatalog, searchCatalog } from "../server/catalog";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;

test("persists independent testnet and mainnet snapshots and reuses a recent observation", { skip: !connection }, async context => {
  const admin = new Pool({ connectionString: connection });
  const schema = "catalog_test_" + randomUUID().replaceAll("-", "");
  const address = new URL(connection!);
  address.searchParams.set("options", "-c search_path=" + schema);
  const prior = process.env.DATABASE_URL;
  const fetcher = context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
    const url = new URL(String(target));
    if (!url.hostname.endsWith("blocky402.com")) return new Response(null, { status: 503 });
    const network = url.hostname === "api.testnet.blocky402.com" ? "hedera:testnet" : "hedera:mainnet";
    return Response.json({
      pagination: { total: 1 }, items: [{ resource: "https://example.org/inference", description: "Text generation",
        accepts: [{ network, asset: "0.0.0", amount: network === "hedera:testnet" ? "1" : "2" }] }],
    });
  });
  try {
    await admin.query("CREATE SCHEMA " + schema);
    process.env.DATABASE_URL = address.toString();
    const [testnet, mainnet] = await Promise.all([refreshCatalog("hedera:testnet"), refreshCatalog("hedera:mainnet")]);
    const calls = fetcher.mock.callCount();
    const observed = await searchCatalog("hedera:testnet", "text");
    assert.equal(observed.observedAt, testnet.observedAt);
    assert.equal(observed.listings[0].amountAtomic, "1");
    assert.equal((await searchCatalog("hedera:mainnet", "text")).observedAt, mainnet.observedAt);
    assert.equal((await searchCatalog("hedera:mainnet", "text")).listings[0].amountAtomic, "2");
    assert.equal(fetcher.mock.callCount(), calls);
  } finally {
    if (prior === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prior;
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  }
});
