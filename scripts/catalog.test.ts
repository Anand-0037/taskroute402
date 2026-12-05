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

test("uses only the mainnet directory and includes only mainnet listings", async (context) => {
  const request = context.mock.method(globalThis, "fetch", async () => Response.json({
    pagination: { total: 1 },
    items: [{ resource: "https://example.org/both", accepts: [
      { network: "hedera:mainnet", asset: "0.0.0", amount: "7" },
      { network: "hedera:testnet", asset: "0.0.0", amount: "9" },
    ] }],
  }));
  const result = await (await quoteRequest({ network: "hedera:mainnet", task: "Export x402 directory as CSV" })).json();
  assert.equal(result.kind, "catalog");
  assert.equal(result.network, "hedera:mainnet");
  assert.equal(result.offers, 1);
  assert.doesNotMatch(result.csv, /hedera:testnet/);
  assert.equal(request.mock.calls[0].arguments[0], "https://api.blocky402.com/discovery/resources?limit=100&offset=0");
});

test("does not route a mainnet market snapshot to testnet checkout", async (context) => {
  const fetcher = context.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected network request"); });
  const blocked = await (await quoteRequest({ network: "hedera:mainnet", task: "Get ETH/USD market snapshot", maxPrice: "1", deadline: "asap" })).json();
  const mismatch = await quoteRequest({ network: "hedera:mainnet", task: "Export testnet x402 directory as CSV" });
  assert.equal(blocked.kind, "unavailable");
  assert.equal(blocked.quote, undefined);
  assert.equal(mismatch.status, 400);
  assert.equal(fetcher.mock.callCount(), 0);
});

test("fetches the fee rate from the selected Mirror Node and rejects expired rates", async (context) => {
  const request = context.mock.method(globalThis, "fetch", async () => Response.json({
    current_rate: { cent_equivalent: 45, hbar_equivalent: 10, expiration_time: Math.floor(Date.now() / 1000) + 60 },
  }));
  const task = "Show the Hedera network exchange rate";
  const result = await (await quoteRequest({ network: "hedera:mainnet", task })).json();
  assert.equal(result.kind, "exchange-rate");
  assert.equal(result.usdPerHbar, "0.04500000");
  assert.equal(request.mock.calls[0].arguments[0], "https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate");
  request.mock.mockImplementation(async () => Response.json({
    current_rate: { cent_equivalent: 45, hbar_equivalent: 10, expiration_time: 123 },
  }));
  const expired = await quoteRequest({ network: "hedera:testnet", task });
  assert.equal(expired.status, 503);
  assert.equal(request.mock.calls[1].arguments[0], "https://testnet.mirrornode.hedera.com/api/v1/network/exchangerate");
});
