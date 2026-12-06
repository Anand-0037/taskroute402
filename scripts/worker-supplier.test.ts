import assert from "node:assert/strict";
import { test } from "node:test";
import { quoteRequest } from "../server/quotes";
import { getSupplierQuote, marketResult, mirrorContainsSupplierTransfer, pickMarketPair, supplierTransactionKey } from "../server/worker-supplier";

const sample = {
  scheme: "exact",
  network: "hedera:testnet",
  asset: "0.0.0",
  payTo: "0.0.11716440",
  amount: "1000000",
  maxTimeoutSeconds: 120,
  extra: { feePayer: "0.0.7162784" },
};
const resource = {
  url: "https://oracle7-production.up.railway.app/quote/:pair",
  mimeType: "application/json",
};

test("matches one requested market and confirms the response names it", () => {
  assert.equal(pickMarketPair("Give me the latest HBAR market snapshot."), "HBAR-USD");
  assert.equal(pickMarketPair("Give me the latest Bitcoin market price."), "BTC-USD");
  assert.equal(pickMarketPair("Compare BTC and ETH prices."), null);
  assert.equal(pickMarketPair("Draw me an icon."), null);
  assert.equal(pickMarketPair("Get the BTC USD price for January 1, 2020"), null);
  assert.equal(pickMarketPair("Get the BTC USD price from Kraken only"), null);
  assert.equal(pickMarketPair("Get the current BTC price in EUR"), null);
  assert.equal(pickMarketPair("Get the current BTC USD price from Coinbase"), "BTC-USD");
  assert.match(marketResult("HBAR-USD", { pair: "HBAR-USD", price: 0.057, source: "Oracle data" }), /\$0\.057/);
  assert.throws(() => marketResult("HBAR-USD", { pair: "BTC-USD", price: 1 }), /invalid price/);
  assert.equal(supplierTransactionKey("0.0.123@1796400000.1234"), "0.0.123-1796400000-000001234");
});

test("rejects stale, future and malformed observation times and labels missing observations", () => {
  const now = Date.now();
  const snapshot = { pair: "ETH-USD", price: 2000 };
  const valid = new Date(now - 60_000).toISOString();
  const floor = now - 120_000;
  assert.ok(marketResult("ETH-USD", { ...snapshot, observedAt: valid }, undefined, floor).includes("Observed: " + valid));
  assert.match(marketResult("ETH-USD", snapshot, undefined, floor), /Source observation time was unavailable/);
  for (const observedAt of [new Date(floor - 1).toISOString(), new Date(now + 300_000).toISOString(), "today"]) {
    assert.throws(() => marketResult("ETH-USD", { ...snapshot, observedAt }, undefined, floor), /invalid or stale/);
  }
});

test("a combined market and sentiment request never opens checkout for only the snapshot", async (context) => {
  const upstream = context.mock.method(globalThis, "fetch", async (url: string | URL, options?: RequestInit) => {
    assert.equal(new Headers(options?.headers).has("payment-signature"), false);
    return new Response(null, { status: 503 });
  });
  for (const [task, expected] of [
    ["Get current BTC/USD price and summarize recent Bitcoin news sentiment", "unavailable"],
    ["Get current BTC/USD price with a maximum age of 5 minutes", "clarify"],
    ["Get current BTC/USD price within the past 60 seconds", "clarify"],
    ["Get the BTC/USD market snapshot and add tomorrow's price forecast", "unavailable"],
    ["Get a market price for ETH and produce a video with captions", "unavailable"],
  ]) {
    const response = await quoteRequest({ task, maxPrice: "0.05", deadline: "hour" });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.kind, expected);
    assert.equal(result.quote, undefined);
  }
  const hosts = upstream.mock.calls.map(call => new URL(String(call.arguments[0])).hostname);
  assert.deepEqual(hosts.sort(), ["api.testnet.blocky402.com", "facilitator.amnt.io", "spread-agent.vercel.app"]);
  assert.equal(pickMarketPair("Get the current ETH/USD price and tell me the source and time you retrieved it"), "ETH-USD");
});

test("accepts only the approved native testnet rail within the saved budget", async (context) => {
  const response = (terms: object) => new Response(null, {
    status: 402,
    headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, resource, accepts: [terms] })).toString("base64") },
  });
  let terms = sample;
  const call = context.mock.method(globalThis, "fetch", async () => response(terms));
  const quote = await getSupplierQuote("HBAR-USD");
  assert.equal(call.mock.calls[0]?.arguments[0], "https://oracle7-production.up.railway.app/quote/HBAR-USD");
  assert.equal(quote.amount, "1000000");
  await assert.rejects(getSupplierQuote("HBAR-USD", "999999"), /spend limit/);
  terms = { ...sample, network: "hedera:mainnet" };
  await assert.rejects(getSupplierQuote("HBAR-USD"), /approved testnet route/);
  terms = { ...sample, payTo: "0.0.123456" };
  await assert.rejects(getSupplierQuote("HBAR-USD"), /approved testnet route/);
  terms = { ...sample, extra: { feePayer: "0.0.9" } };
  await assert.rejects(getSupplierQuote("HBAR-USD"), /approved testnet route/);
  await assert.rejects(getSupplierQuote("file:///etc/passwd"), /Unsupported market pair/);
});

test("live Oracle7 endpoint quotes the approved testnet price without paying", {
  skip: process.env.TASKROUTE_CHECK_LIVE_SUPPLIER !== "1",
}, async () => {
  const quote = await getSupplierQuote("HBAR-USD");
  assert.equal(quote.amount, "1000000");
  assert.equal(quote.asset, "0.0.0");
  assert.equal(quote.network, "hedera:testnet");
});

test("requires an exact testnet mirror debit and credit before treating a supplier as paid", () => {
  const id = "0.0.7162784-1796400000-123400000";
  const transaction = {
    transaction_id: id,
    name: "CRYPTOTRANSFER",
    result: "SUCCESS",
    nonce: 0,
    scheduled: false,
    transfers: [
      { account: "0.0.7162784", amount: -3564 },
      { account: "0.0.99", amount: -1000000 },
      { account: "0.0.11716440", amount: 1000000 },
    ],
  };
  const isPaid = (candidate: typeof transaction) => mirrorContainsSupplierTransfer({ transactions: [candidate] }, id, "0.0.99", "0.0.11716440", "1000000");
  assert.equal(isPaid(transaction), true);
  assert.equal(isPaid({ ...transaction, result: "INSUFFICIENT_ACCOUNT_BALANCE" }), false);
  assert.equal(isPaid({ ...transaction, nonce: 1 }), false);
  assert.equal(isPaid({ ...transaction, transfers: transaction.transfers.slice(1).map((value) => ({ ...value, amount: value.amount / 2 })) }), false);
});

test("the approved supplier quote produces a native Hedera payment payload without broadcasting", async () => {
  const { x402Client, x402HTTPClient } = await import("@x402/core/client");
  const { createClientHederaSigner, PrivateKey, Transaction, TransferTransaction } = await import("@x402/hedera");
  const { ExactHederaScheme } = await import("@x402/hedera/exact/client");
  const signer = createClientHederaSigner("0.0.12345", PrivateKey.generateED25519(), { network: "hedera:testnet" });
  const client = new x402HTTPClient(new x402Client()
    .register("hedera:testnet", new ExactHederaScheme(signer))
    .setSpendControls({ allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: "1000000" }] }));
  const payload = await client.createPaymentPayload({
    x402Version: 2,
    resource,
    accepts: [{ ...sample, network: "hedera:testnet" }],
  });
  assert.equal(typeof payload.payload.transaction, "string");
  const transaction = Transaction.fromBytes(Buffer.from(String(payload.payload.transaction), "base64"));
  assert.ok(transaction instanceof TransferTransaction);
  assert.equal(transaction.transactionId?.accountId?.toString(), sample.extra.feePayer);
  assert.ok(supplierTransactionKey(transaction.transactionId?.toString() ?? ""));
});

test("retries an unsigned quote after a transient upstream status and stops on rejected terms", async (context) => {
  const header = Buffer.from(JSON.stringify({ x402Version: 2, resource, accepts: [sample] })).toString("base64");
  let attempts = 0;
  context.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    assert.equal(init?.method, undefined);
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    attempts++;
    if (attempts === 1) return new Response("Temporarily unavailable", { status: 503 });
    if (attempts === 2) return new Response(null, { status: 402, headers: { "payment-required": header } });
    return new Response(null, { status: 429 });
  });
  assert.equal((await getSupplierQuote("ETH-USD")).amount, "1000000");
  assert.equal(attempts, 2);
  await assert.rejects(getSupplierQuote("ETH-USD"), /did not return an x402 quote/);
  assert.equal(attempts, 3);
});
