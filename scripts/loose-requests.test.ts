import assert from "node:assert/strict";
import { test } from "node:test";
import { planMarketTask } from "../server/market-task";
import { generalTextPrompt } from "../lib/request-kind";
import { rhizoResult } from "../server/rhizo";

test("understands loosely typed single-coin price questions", () => {
  for (const [request, pair] of [["tellm e market price or  btc", "BTC-USD"], ["btc rate pls", "BTC-USD"],
    ["whats eth worth", "ETH-USD"], ["current value of ethereum?", "ETH-USD"], ["hbar price", "HBAR-USD"]] as const) {
    assert.equal(planMarketTask(request)?.pair, pair, request);
  }
  for (const request of ["buy btc at market price", "btc or eth price", "alert me when btc price drops", "btc price and write a tweet"]) {
    assert.equal(planMarketTask(request), null, request);
  }
});

test("ordinary writing about a coin is text work, not a price lookup", () => {
  assert.match(generalTextPrompt("write a tweet about hedera") ?? "", /write a tweet about hedera$/);
  assert.equal(generalTextPrompt("what is the hedera price"), null);
});

test("a truncated reasoning-model answer names the failed check", () => {
  const reply = { model: "nvidia/nemotron-3-super-120b", choices: [{ finish_reason: "length", message: { role: "assistant", content: "1. Half" } }] };
  assert.throws(() => rhizoResult(reply), /finish_reason length/);
  assert.equal(rhizoResult({ ...reply, choices: [{ ...reply.choices[0], finish_reason: "stop" }] }), "1. Half");
});
