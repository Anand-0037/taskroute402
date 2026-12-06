import assert from "node:assert/strict";
import { test } from "node:test";
import { GET } from "../app/api/transactions/[id]/route";

test("the HashScan redirect distinguishes an unindexed transaction from a Mirror Node outage", async context => {
  const id = "0.0.123-1796400000-000000001";
  const timestamp = "1796400002.000000001";
  const request = new Request("http://localhost/api/transactions/" + id);
  const get = () => GET(request, { params: Promise.resolve({ id }) });
  let upstream = new Response(null, { status: 503 });
  context.mock.method(globalThis, "fetch", async () => upstream);

  const outage = await get();
  assert.equal(outage.status, 503);
  assert.equal(outage.headers.get("Cache-Control"), "no-store");
  upstream = new Response(null, { status: 404 });
  const missing = await get();
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("Cache-Control"), "no-store");
  upstream = Response.json({ transactions: [{ transaction_id: id, consensus_timestamp: timestamp, result: "SUCCESS", nonce: 0 }] });
  const indexed = await get();
  assert.equal(indexed.status, 307);
  assert.equal(indexed.headers.get("Location"), "https://hashscan.io/testnet/transaction/" + timestamp);
});
