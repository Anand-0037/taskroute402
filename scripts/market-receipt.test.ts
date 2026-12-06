import assert from "node:assert/strict";
import { test } from "node:test";
import { marketSnapshotData, parseMarketReceipt } from "../lib/market-receipt";
import { buyerReceiptDetails } from "../server/buyer-receipt-details";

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

test("receipt metadata exposes the saved choice and actual token debit without private buyer data", () => {
  const fixture: Parameters<typeof buyerReceiptDetails>[0] & { task: string; buyer_account: string } = {
    task: "private prompt",
    buyer_account: "0.0.99999",
    pair: "BTC-USD",
    market_plan: { pair: "BTC-USD", deliverable: "BTC/USD threshold check", steps: [] },
    supplier_provider: "vouch",
    supplier_cost: "440000000",
    supplier_spend_atomic: "4000",
    supplier_tx: "0.0.7162784-1796450000-123456789",
    settlement_verified: true,
    supplier_decision: { strategy: "lowest-eligible-estimated-cost", selected: "vouch", candidates: [
      { provider: "oracle7", status: "unavailable" },
      { provider: "vouch", status: "eligible", amount: "4000", asset: "0.0.429274" },
    ] },
  };
  const details = buyerReceiptDetails(fixture);
  assert.equal(details.promisedWork, "BTC/USD threshold check");
  assert.equal(details.route?.provider, "vouch");
  assert.match(details.route?.reason ?? "", /only eligible quote/);
  assert.equal(details.route?.shortlist.length, 2);
  assert.deepEqual(details.supplierDebit, { amountAtomic: "4000", asset: "0.0.429274" });
  assert.doesNotMatch(JSON.stringify(details), /private prompt|0\.0\.99999/);
  assert.equal(buyerReceiptDetails({ ...fixture, supplier_cost: "0" }).supplierDebit, undefined);
  assert.equal(buyerReceiptDetails({ ...fixture, settlement_verified: false }).supplierDebit, undefined);
});

test("receipt distinguishes the initial quote from the recorded supplier and native debit", () => {
  const details = buyerReceiptDetails({
    pair: "BTC-USD",
    supplier_provider: "oracle7",
    supplier_cost: "1000000",
    supplier_spend_atomic: null,
    supplier_tx: "0.0.7162784-1796450000-123456789",
    settlement_verified: true,
    supplier_decision: { strategy: "lowest-eligible-estimated-cost", selected: "vouch", candidates: [
      { provider: "oracle7", status: "eligible", amount: "1000000", asset: "0.0.0" },
      { provider: "vouch", status: "eligible", amount: "1000", asset: "0.0.429274" },
    ] },
  });
  assert.equal(details.promisedWork, "BTC/USD market snapshot with source and retrieval time");
  assert.equal(details.route?.selectedAtQuote, "vouch");
  assert.equal(details.route?.provider, "oracle7");
  assert.match(details.route?.reason ?? "", /lowest estimated cost/);
  assert.deepEqual(details.supplierDebit, { amountAtomic: "1000000", asset: "0.0.0" });
});



test("a Scoutbook receipt shows its own deliverable and confirmed native debit", () => {
  const fixture = {
    pair: "SCOUTBOOK", supplier_provider: "scoutbook", subcontract_kind: "scoutbook_feed",
    supplier_cost: "1000000", supplier_spend_atomic: null, supplier_tx: "0.0.7162784-1796450000-123456789",
    settlement_verified: true,
  } as const;
  const details = buyerReceiptDetails(fixture);
  assert.equal(details.promisedWork, "A source-linked shortlist of open crypto contests and bounties");
  assert.equal(details.route?.provider, "scoutbook");
  assert.match(details.route?.reason ?? "", /supplies the listings and their source links/);
  assert.deepEqual(details.supplierDebit, { amountAtomic: "1000000", asset: "0.0.0" });
  assert.equal(buyerReceiptDetails({ ...fixture, supplier_cost: "0" }).supplierDebit, undefined);
  assert.equal(buyerReceiptDetails({ ...fixture, settlement_verified: false }).supplierDebit, undefined);
});

test("a mixed Scoutbook receipt promises the shortlist and tracks the read-only lookups", () => {
  const details = buyerReceiptDetails({
    pair: "SCOUTBOOK", supplier_provider: "scoutbook", subcontract_kind: "mixed_work",
    supplier_cost: "1000000", supplier_spend_atomic: null, supplier_tx: "0.0.7162784-1796450000-123456789",
    settlement_verified: true, mixed_lookups: [{ kind: "exchange-rate" }],
  });
  assert.match(details.promisedWork ?? "", /Scoutbook shortlist and the requested lookup results/);
  assert.equal(details.route?.provider, "scoutbook");
  assert.equal(details.expectedLookupCount, 1);
  assert.deepEqual(details.supplierDebit, { amountAtomic: "1000000", asset: "0.0.0" });
});

test("Scoutbook and Rhizo quote terms describe two steps without an aggregate supplier payment", () => {
  const details = buyerReceiptDetails({
    pair: "COMPOSED", subcontract_kind: "composed_scoutbook", supplier_provider: "scoutbook",
    supplier_cost: "1400000", supplier_spend_atomic: null, supplier_tx: null, settlement_verified: true,
  });
  assert.equal(details.scoutbookComposition, true);
  assert.match(details.promisedWork ?? "", /Scoutbook shortlist and a Rhizo briefing/);
  assert.equal(details.supplierDebit, undefined);
  assert.equal(details.route, undefined);
});

test("an independent shortlist receipt promises the two results without a handoff claim", () => {
  const details = buyerReceiptDetails({
    pair: "COMPOSED", subcontract_kind: "composed_independent_scoutbook", supplier_provider: "oracle7",
    supplier_cost: "1400000", supplier_spend_atomic: null, supplier_tx: null, settlement_verified: true,
  });
  assert.equal(details.scoutbookComposition, true);
  assert.equal(details.scoutbookCompositionIndependent, true);
  assert.equal(details.promisedWork, "Two requested outputs, including a source-linked Scoutbook shortlist");
  assert.equal(details.supplierDebit, undefined);
});

test("exports decimal USD and keeps missing or invalid source times distinct", () => {
  const snapshot = marketSnapshotData([
    "BTC-USD market snapshot", "Reported price: $60,002.015", "Supplier: Oracle7",
    "Observed: latest", "Retrieved: 2026-12-05T12:00:30.000Z",
  ].join("\n"));
  assert.deepEqual(snapshot, {
    pair: "BTC/USD", priceUsd: "60002.015", source: "Oracle7",
    observedAt: null, aggregatedAt: null, retrievedAt: "2026-12-05T12:00:30.000Z",
  });
  assert.equal(marketSnapshotData("A text answer"), undefined);
});
