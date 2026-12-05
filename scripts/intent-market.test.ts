import assert from "node:assert/strict";
import { test } from "node:test";
import { marketClarification, planMarketTask } from "../server/market-task";
import { pickMarketPair } from "../server/worker-supplier";

test("short pairs and natural spot questions produce the same scoped plan", () => {
  for (const request of ["BTC/USD", "BTC - USD", "bitcoin price?", "how much is a bitcoin in dollars?",
    "What’s the price of one bitcoin?", "Could you show me BTC/USD?", "Could you give me Bitcoin’s current price?",
    "What’s bitcoin going for right now?", "I need the price of bitcoin",
    "I’d like to know the bitcoin price", "Please fetch the latest bitcoin market price in US dollars right now"]) {
    assert.equal(planMarketTask(request)?.pair, "BTC-USD", request);
    assert.equal(marketClarification(request), null, request);
  }
  assert.equal(pickMarketPair(" BTC/USD? "), "BTC-USD");
  assert.equal(pickMarketPair("Hedera / USD"), "HBAR-USD");
  assert.equal(planMarketTask("Buy a current ETH/USD market snapshot")?.pair, "ETH-USD");
});

test("market clarification preserves the asset or offers only supported choices", () => {
  for (const [request, expected, reason] of [
    ["What is the current price?", ["HBAR/USD", "BTC/USD", "ETH/USD", "SOL/USD", "USDC/USD"], /which asset/i],
    ["What was the BTC price yesterday?", ["BTC/USD"], /historical/i],
    ["How much is one bitcoin in euros?", ["BTC/USD"], /US dollars/],
    ["Get BTC and ETH prices", ["BTC/USD", "ETH/USD"], /one asset/i],
  ] as const) {
    assert.equal(planMarketTask(request), null, request);
    const clarify = marketClarification(request);
    assert.ok(clarify, request);
    assert.match(clarify.message, reason);
    assert.deepEqual(clarify.alternatives.map(option => option.label), expected);
    for (const { label, task } of clarify.alternatives) {
      assert.equal(planMarketTask(task)?.pair.replace("-", "/"), label, task);
    }
  }
});

test("a mention of the asset or price cannot authorize a smaller paid task", () => {
  for (const request of ["Buy BTC/USD", "Sell a BTC/USD snapshot to my customer", "monitor BTC price",
    "Notify me about the Bitcoin price", "How much is my bitcoin wallet worth?",
    "Make a BTC price prediction for tomorrow", "What will SOL price be tomorrow?",
    "Make a chart of the ETH price", "Get HBAR price, write a song", "What is the ETH price in DOGE?",
    "How much is 12 BTC in dollars?", "Tell me the price of Ethereum on Binance", "Bitcoin futures price",
    "Give me the BTC price with a confidence interval", "What is the price of the laptop?"]) {
    assert.equal(planMarketTask(request), null, request);
    assert.equal(marketClarification(request), null, request);
  }
});
