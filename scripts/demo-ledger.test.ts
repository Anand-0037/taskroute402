import assert from "node:assert/strict";
import { test } from "node:test";
import { readEvidence, summarizeDemoLedger, type LedgerOrder } from "../server/demo-ledger";
import { supplierPayTo } from "../server/worker-supplier";

const seller = "0.0.111";
const buyer = "0.0.222";
const sponsor = "0.0.333";
const from = new Date("2026-12-04T18:00:00Z");
const to = new Date("2026-12-04T18:01:00Z");
const start = Math.floor(from.getTime() / 1000);
const buyerRef = sponsor + "-" + start + "-000000001";
const supplierRef = sponsor + "-" + start + "-000000002";
const refundRef = seller + "-" + start + "-000000003";
const failedRefundRef = seller + "-" + start + "-000000004";
const order: LedgerOrder = {
  id: "record-1", pair: "ETH-USD", status: "delivered", pay_to: seller, buyer_account: buyer,
  amount: "2000000", settlement_verified: true, payment_tx: buyerRef,
  supplier_tx: supplierRef, supplier_intent: "1000000", supplier_cost: "1000000",
  refund_tx: null, refund_amount: "0", refund_fee: "0", updated_at: new Date(from.getTime() + 30_000),
};

function record(id: string, second: number, transfers: [string, number][], fee: number, result = "SUCCESS") {
  return {
    transaction_id: id, consensus_timestamp: (start + second) + ".000000000",
    nonce: 0, name: "CRYPTOTRANSFER", result, charged_tx_fee: fee,
    transfers: transfers.map(([account, amount]) => ({ account, amount })),
  };
}

const buyerTransfer = record(buyerRef, 1, [[buyer, -2_000_000], [seller, 2_000_000]], 400_000);
const supplierTransfer = record(supplierRef, 2, [[seller, -1_000_000], [supplierPayTo, 1_000_000]], 300_000);
const evidenceFor = (row: ReturnType<typeof record>) => readEvidence(row.transaction_id, { transactions: [row] });
const buyerEvidence = evidenceFor(buyerTransfer);
const supplierEvidence = evidenceFor(supplierTransfer);

test("counts builder-funded testnet delivery separately from real revenue and sponsored fees", () => {
  const report = summarizeDemoLedger([order], new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence]]),
    from, to, new Map([[order.id, "builder-controlled"]]));
  assert.equal(report.totals.buyerPayments, "2000000");
  assert.equal(report.totals.builderControlledTestnetReceipts, "2000000");
  assert.equal(report.totals.realRevenue, "0");
  assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, []);
  assert.equal(report.totals.supplierDebits, "1000000");
  assert.equal(report.totals.sellerNetworkFees, "0");
  assert.equal(report.totals.externallyPaidNetworkFees, "700000");
  assert.equal(report.totals.sellerNetTransferMovement, "1000000");
  assert.equal(report.reconciliation.completeForRecordedReferences, true);
  assert.match(report.orders[0].entries[0].hashScan, /hashscan\.io\/testnet\/transaction\//);
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes(buyer + "\""));
});

test("retains a paid supplier call without delivery, refund principal and the seller's fee", () => {
  const evidence = new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence],
    [refundRef, evidenceFor(record(refundRef, 3, [[seller, -2_500_000], [buyer, 2_000_000]], 500_000))]]);
  const report = summarizeDemoLedger([{ ...order, status: "refunded", refund_tx: refundRef,
    refund_amount: "2000000", refund_fee: "500000" }], evidence, from, to, new Map());
  assert.equal(report.totals.recognizedTestnetReceipts, "0");
  assert.equal(report.totals.supplierDebitsWithoutDeliveryAsOfExport, "1000000");
  assert.equal(report.totals.refundPrincipal, "2000000");
  assert.equal(report.totals.sellerNetworkFees, "500000");
  assert.equal(report.totals.sellerNetTransferMovement, "-1500000");
  assert.equal(report.reconciliation.completeForRecordedReferences, true);
});

test("excludes transfers at the period end and distinguishes a failed refund fee from unresolved supplier spend", () => {
  const evidence = new Map([[buyerRef, evidenceFor({ ...buyerTransfer, consensus_timestamp: start + ".000000000" })],
    [failedRefundRef, evidenceFor(record(failedRefundRef, 3, [[seller, -50_000]], 50_000, "INSUFFICIENT_PAYER_BALANCE"))]]);
  const pending = { ...order, status: "needs_review", supplier_cost: "0", refund_tx: failedRefundRef } as const;
  const report = summarizeDemoLedger([pending], evidence, from, to, new Map());
  assert.equal(report.totals.buyerPayments, "2000000");
  assert.equal(report.totals.refundPrincipal, "0");
  assert.equal(report.totals.sellerNetworkFees, "50000");
  assert.equal(report.reconciliation.completeForRecordedReferences, false);
  assert.equal(report.reconciliation.unresolved[0].role, "supplier");
  const boundary = String(Math.floor(to.getTime() / 1000)) + ".000000000";
  evidence.set(buyerRef, evidenceFor({ ...buyerTransfer, consensus_timestamp: boundary }));
  assert.equal(summarizeDemoLedger([pending], evidence, from, to, new Map()).totals.buyerPayments, "0");
});

test("rejects ambiguous primary Mirror Node records and accepts an indexed duplicate alongside the original", () => {
  const duplicate = { ...buyerTransfer, result: "DUPLICATE_TRANSACTION" };
  assert.equal(readEvidence(buyerRef, { transactions: [buyerTransfer, buyerTransfer] }), null);
  assert.equal(readEvidence(buyerRef, { transactions: [buyerTransfer, duplicate] })?.result, "SUCCESS");
});

test("counts a duplicate transaction fee without counting its principal transfer", () => {
  const duplicate = record(buyerRef, 5, [], 25_000, "DUPLICATE_TRANSACTION");
  const paymentEvidence = readEvidence(buyerRef, { transactions: [buyerTransfer, duplicate, duplicate] });
  const report = summarizeDemoLedger([order], new Map([[buyerRef, paymentEvidence], [supplierRef, supplierEvidence]]), from, to, new Map());
  assert.equal(report.totals.buyerPayments, "2000000");
  assert.equal(report.totals.externallyPaidNetworkFees, "725000");
  assert.equal(report.orders[0].entries.filter(entry => entry.status === "DUPLICATE_TRANSACTION").length, 1);
});

test("independent work requires delivered output and both matching payments", () => {
  const counterparties = new Map([[order.id, "independent-attested" as const]]);
  const evidence = new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence]]);
  const report = summarizeDemoLedger([order], evidence, from, to, counterparties);
  assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, [order.id]);
  const noSupplier = summarizeDemoLedger([{ ...order, supplier_tx: null }], evidence, from, to, counterparties);
  assert.deepEqual(noSupplier.independentTestnetWork.reconciledOrderIds, []);
  evidence.set(supplierRef, null);
  const unresolved = summarizeDemoLedger([order], evidence, from, to, counterparties);
  assert.deepEqual(unresolved.independentTestnetWork.reconciledOrderIds, []);
});
