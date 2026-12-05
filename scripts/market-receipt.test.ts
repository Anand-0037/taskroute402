import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMarketReceipt } from "../lib/market-receipt";

test("formats a stored snapshot without confusing retrieval time with observation time", () => {
  assert.deepEqual(parseMarketReceipt([
    "ETH-USD market snapshot", "Reported price: $1,550.50", "Reported 1-hour change: 1%",
    "Supplier: Oracle7 (coinbase-exchange 1m candles)", "Retrieved: 2026-12-04T16:45:57.000Z",
  ].join("\r\n")), {
    pair: "ETH/USD", price: "$1,550.50", source: "Oracle7 (coinbase-exchange 1m candles)",
    retrieved: "2026-12-04T16:45:57.000Z",
  });
});

test("leaves missing metadata unset and falls back for unrecognized results", () => {
  assert.deepEqual(parseMarketReceipt("HBAR-USD market snapshot\nReported price: $0.0475\nRetrieved: soon"),
    { pair: "HBAR/USD", price: "$0.0475", source: undefined, retrieved: undefined });
  assert.equal(parseMarketReceipt("Other result\nReported price: $1.00"), null);
});
