import assert from "node:assert/strict";
import { test } from "node:test";
import { quoteRequest } from "../server/quotes";

test("returns the requested catalog CSV without an order, budget, or payment", async context => {
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(String(url));
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    return Response.json({
      pagination: { total: 3 },
      items: [
        { resource: "https://example.org/test", description: ' =HYPERLINK("https://example.org")',
          accepts: [{ network: "hedera:testnet", asset: "0.0.0", amount: "100" }] },
        { resource: "https://example.org/main", accepts: [{ network: "hedera:mainnet", asset: "0.0.0", amount: "10" }] },
        { resource: "http://localhost/test", accepts: [{ network: "hedera:testnet", asset: "0.0.0", amount: "100" }] },
      ],
    });
  });
  const response = await quoteRequest({ task: "List x four zero two endpoints that accept testnet payment as a CSV." });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.kind, "catalog");
  assert.equal(result.offers, 1);
  assert.equal(result.quote, undefined);
  assert.equal(result.csv.split("\r\n").length, 3);
  assert.match(result.csv, /https:\/\/example\.org\/test/);
  assert.match(result.csv, /"'=HYPERLINK/);
  assert.doesNotMatch(result.csv, /example\.org\/main|localhost/);
  assert.deepEqual(requests, ["https://api.testnet.blocky402.com/discovery/resources?limit=100&offset=0"]);
});
