import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMarketTaskResult, planMarketTask } from "../server/market-task";

test("creates a scoped two-step snapshot or three-step threshold comparison", () => {
  const snapshot = planMarketTask("Get the current ETH/USD price and tell me the source and time you retrieved it");
  assert.equal(snapshot?.pair, "ETH-USD");
  assert.equal(snapshot?.steps.length, 2);
  assert.equal(applyMarketTaskResult(snapshot, "snapshot", {}), "snapshot");

  const comparison = planMarketTask("Tell me if the current BTC/USD price is above $100,000");
  assert.equal(comparison?.pair, "BTC-USD");
  assert.equal(comparison?.steps.length, 3);
  assert.equal(comparison?.thresholdUsd, "100000");
  assert.match(applyMarketTaskResult(comparison, "snapshot", { price: 100000.01 }), /Threshold check: Met/);
  assert.match(applyMarketTaskResult(comparison, "snapshot", { price: 100000 }), /Threshold check: Not met/);
  assert.match(applyMarketTaskResult(planMarketTask("Is ETH/USD price below $2026?"), "snapshot", { price: 2000 }), /Threshold check: Met/);
  assert.throws(() => applyMarketTaskResult(comparison, "snapshot", { price: "100000.01" }), /valid reported price/);
});

test("understands direct market questions without broadening paid work", () => {
  assert.equal(planMarketTask("How much is one bitcoin in dollars right now?")?.pair, "BTC-USD");
  assert.equal(planMarketTask("What’s SOL trading at on Hedera testnet?")?.pair, "SOL-USD");
  assert.equal(planMarketTask("What is Hedera worth in USD?")?.pair, "HBAR-USD");
  assert.equal(planMarketTask("Is BTC over $100k?")?.thresholdUsd, "100000");
  assert.equal(planMarketTask("Is ETH under 2.5k USD?")?.thresholdDirection, "below");
  assert.equal(planMarketTask("Is BTC over 100k?"), null);
  assert.equal(planMarketTask("How much is one bitcoin in rupees?"), null);
  assert.equal(planMarketTask("What’s SOL trading at and email me?"), null);
});

test("rejects partial orders and unsupported or malformed comparisons before quoting", () => {
  for (const input of [
    "Get the BTC/USD price and give me a forecast",
    "Tell me if the BTC/USD price is above €100,000",
    "Tell me if the BTC/USD price is above $100,00",
    "Tell me if the BTC/USD price is above $0",
    "Tell me if the BTC price is above 100,000",
    "Get the BTC/USD price and email me",
    "Get the BTC/USD price from Coinbase",
    "Get the BTC/USD price via a specific unrelated data provider",
    "Get the BTC/USD price and write a website",
    "Get the BTC/USD price then do my taxes",
    "Tell me if the BTC/USD price is above $100,000 and trade for me",
    "Send an alert when the BTC/USD price is above $100,000",
  ]) assert.equal(planMarketTask(input), null, input);
});

test("the quote API publishes the buyer's scoped outcome before checkout", async context => {
  const { quoteRequest } = await import("../server/quotes");
  const oracle = "https://oracle7-production.up.railway.app";
  const mock = context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    assert.equal(String(input), oracle + "/quote/ETH-USD");
    return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
      x402Version: 2, resource: { url: oracle + "/quote/:pair", mimeType: "application/json" },
      accepts: [{ network: "hedera:testnet", scheme: "exact", asset: "0.0.0", payTo: "0.0.11716440",
        amount: "1000000", maxTimeoutSeconds: 120, extra: { feePayer: "0.0.7162784" } }],
    }) } });
  });

  const task = "Tell me if the current ETH/USD price is above $2026";
  const response = await quoteRequest({ task, maxPrice: "0.001", deadline: "hour" });
  const result = await response.json();
  assert.equal(result.kind, "budget");
  assert.equal(result.quote, undefined);
  assert.match(result.work.deliverable, /ETH\/USD snapshot and a one-time comparison against \$2,026\.00/);
  assert.deepEqual(result.work.steps, ["Purchase the ETH/USD snapshot", "Check the result matches the requested pair",
    "Compare the reported price with $2,026.00"]);
  assert.equal(result.procurement.selected, "oracle7");
  assert.match(result.freshnessNote, /no guaranteed maximum age/);
  assert.match(result.freshnessNote, /comparison uses the supplier's reported price/);
  assert.equal(mock.mock.callCount(), 1);

  const ageConstrained = await quoteRequest({
    task: "Get the ETH/USD price, not older than 30 seconds", maxPrice: "1", deadline: "hour",
  });
  const clarification = await ageConstrained.json();
  assert.equal(clarification.kind, "clarify");
  assert.match(clarification.message, /cannot guarantee the market price's age/);
  assert.deepEqual(clarification.alternatives, [{ label: "ETH/USD", task: "Get a current ETH/USD market snapshot" }]);
  assert.equal(clarification.quote, undefined);
  assert.equal(mock.mock.callCount(), 1);

  const unsupported = await quoteRequest({ task: task + " and trade for me", maxPrice: "1", deadline: "hour" });
  assert.equal((await unsupported.json()).kind, "unavailable");
  assert.equal(mock.mock.callCount(), 1);
});

