import assert from "node:assert/strict";
import { test } from "node:test";
import { getVouchQuote, vouchAsset, vouchMarketResult, vouchRecipient, vouchTransferMatches } from "../server/vouch";
import { readEvidence, summarizeDemoLedger, type LedgerOrder } from "../server/demo-ledger";

const endpoint = "https://usevouch.fly.dev/v1/price?pair=BTC-USD";
const resource = "https://usevouch.fly.dev/v1/price";
const seller = "0.0.1234";
const tx = "0.0.7162784-1796450000-123456789";
const tokenRows = [
  { token_id: vouchAsset, account: seller, amount: -4000 },
  { token_id: vouchAsset, account: vouchRecipient, amount: 4000 },
];
const indexed = {
  transaction_id: tx, result: "SUCCESS", name: "CRYPTOTRANSFER", consensus_timestamp: "1796450001.000000001",
  token_transfers: tokenRows, charged_tx_fee: 200000, transfers: [],
};

test("reads approved Vouch token terms without signing and rejects a higher quote", async context => {
  let amount = "4000";
  const mock = context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    if (String(target).endsWith("/network/exchangerate")) {
      return Response.json({ current_rate: {
        hbar_equivalent: 100, cent_equivalent: 10, expiration_time: Math.ceil(Date.now() / 1000) + 120,
      } });
    }
    assert.equal(String(target), endpoint);
    const challenge = {
      x402Version: 2,
      resource: { url: resource, mimeType: "application/json" },
      accepts: [{ network: "hedera:testnet", scheme: "exact", asset: vouchAsset, payTo: vouchRecipient, amount,
        maxTimeoutSeconds: 300, extra: { feePayer: "0.0.7162784" } }],
    };
    return new Response(null, { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64") } });
  });
  const chosen = await getVouchQuote();
  assert.equal(chosen.provider, "vouch");
  assert.equal(chosen.amount, "4000");
  assert.equal(chosen.costTinybars, "440000000");
  amount = "4001";
  await assert.rejects(getVouchQuote(), /approved test USDC terms/);
  assert.equal(mock.mock.callCount(), 3);
});

test("requires two agreeing sources and labels supplier aggregation separately from retrieval", () => {
  const sample = { status: "AGREED", pair: "BTC-USD", price: 50000, timestamp: "2026-01-01T00:00:00Z",
    sources: [{ source: "one", outlier: false }, { source: "two", outlier: false }] };
  assert.match(vouchMarketResult(sample), /^BTC-USD market snapshot/);
  assert.match(vouchMarketResult(sample), /Aggregated: 2026-01-01T00:00:00Z/);
  assert.throws(() => vouchMarketResult(sample, Date.parse("2026-01-02T00:00:00Z")), /no agreed/);
  assert.throws(() => vouchMarketResult({ ...sample, pair: "ETH-USD" }), /invalid price/);
  assert.throws(() => vouchMarketResult({ ...sample, status: "DISPUTED" }), /no agreed/);
  assert.throws(() => vouchMarketResult({ ...sample, sources: [sample.sources[0]] }), /no agreed/);
});

test("separates proven token spend from HBAR and rejects wrong, absent, or ambiguous principal", () => {
  assert.equal(vouchTransferMatches({ transactions: [indexed] }, tx, seller, "4000"), true);
  assert.equal(vouchTransferMatches({ transactions: [indexed] }, tx, seller, "3900"), false);
  assert.equal(vouchTransferMatches({ transactions: [] }, tx, seller, "4000"), false);
  assert.equal(vouchTransferMatches({ transactions: [indexed, indexed] }, tx, seller, "4000"), false);

  const from = new Date(1796450000_000);
  const to = new Date(1796450010_000);
  const order: LedgerOrder = {
    id: "vouch-order", pair: "BTC-USD", status: "needs_review", amount: "14000000", has_delivery_result: false,
    pay_to: seller, buyer_account: "0.0.4321", payment_tx: null, settlement_verified: true,
    supplier_tx: tx, supplier_intent: "9857735", supplier_cost: "9857735", supplier_provider: "vouch",
    supplier_spend_atomic: "4000", refund_tx: null, refund_amount: "0", refund_fee: "0", updated_at: from,
  };
  const evidence = readEvidence(tx, { transactions: [indexed] });
  const ledger = summarizeDemoLedger([order], new Map([[tx, evidence]]), from, to, new Map());
  assert.equal(ledger.totals.supplierTestUsdcAtomic, "4000");
  assert.equal(ledger.totals.supplierDebits, "0");
  assert.equal(ledger.totals.vouchBudgetedHbarEquivalentTinybars, "9857735");
  assert.equal(ledger.reconciliation.completeForRecordedReferences, true);
});
