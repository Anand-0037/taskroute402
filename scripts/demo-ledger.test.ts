import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Pool } from "pg";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readEvidence, summarizeDemoLedger, type LedgerOrder, type LedgerUnmatchedEvmTransfer } from "../server/demo-ledger";
import { supplierPayTo } from "../server/worker-supplier";
import { rhizoFeePayer, rhizoPayTo } from "../server/rhizo";
import { scoutbookFeePayer, scoutbookPayTo } from "../server/scoutbook";
import { vouchAsset, vouchRecipient } from "../server/vouch";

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
  id: "record-1", pair: "ETH-USD", status: "delivered", pay_to: seller, buyer_account: buyer, has_delivery_result: true,
  amount: "2000000", settlement_verified: true, payment_tx: buyerRef,
  supplier_tx: supplierRef, supplier_intent: "1000000", supplier_cost: "1000000",
  refund_tx: null, refund_amount: "0", refund_fee: "0",
  delivered_at: new Date(from.getTime() + 30_000), updated_at: new Date(from.getTime() + 30_000),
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
  assert.deepEqual(report.orders[0].economics, {
    status: "reconciled", earnedTinybars: "2000000", supplierSpendTinybars: "1000000",
    refundPrincipalTinybars: "0", sellerFeesTinybars: "0", contributionBeforeOperatingCostsTinybars: "1000000",
  });
  assert.equal(report.orderContribution.beforeOperatingCostsTinybars, "1000000");
  assert.equal(report.reconciliation.completeForRecordedReferences, true);
  assert.match(report.orders[0].entries[0].hashScan, /hashscan\.io\/testnet\/transaction\//);
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes(buyer + "\""));
});

test("mixed delivery is recognized only with all private lookups and one distinct in-budget purchase", () => {
  const candidate = { ...order, subcontract_kind: "mixed_work", supplier_budget: "1000000", has_mixed_lookup_results: true };
  const evidence = new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence]]);
  const report = summarizeDemoLedger([candidate], evidence, from, to, new Map([[order.id, "independent-attested"]]));
  assert.equal(report.totals.recognizedTestnetReceipts, "2000000");
  assert.equal(report.totals.supplierDebits, "1000000");
  assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, [order.id]);
  assert.equal(report.orders[0].subcontractKind, "mixed_work");
  assert.equal(report.orders[0].entries.filter(entry => entry.role === "supplier").length, 1);
  for (const orderWithMissingProof of [
    { ...candidate, has_mixed_lookup_results: false },
    { ...candidate, supplier_budget: "999999" },
    { ...candidate, supplier_tx: buyerRef },
  ]) {
    const unresolved = summarizeDemoLedger([orderWithMissingProof], evidence, from, to,
      new Map([[order.id, "independent-attested"]]));
    assert.equal(unresolved.totals.recognizedTestnetReceipts, "0");
    assert.deepEqual(unresolved.independentTestnetWork.reconciledOrderIds, []);
    assert.ok(unresolved.reconciliation.unresolved.some(issue => issue.role === "delivery"));
  }
});

test("Scoutbook delivery requires the right seller, vendor, payer and native transfer", () => {
  const scoutbookReference = scoutbookFeePayer + "-" + start + "-000000002";
  const purchase = record(scoutbookReference, 2, [[seller, -1_000_000], [scoutbookPayTo, 1_000_000]], 300_000);
  const scoutbook: LedgerOrder = { ...order, pair: "SCOUTBOOK", supplier_provider: "scoutbook", subcontract_kind: "scoutbook_feed",
    supplier_budget: "1000000", supplier_tx: scoutbookReference };
  const counterparties = new Map([[order.id, "independent-attested"]] as const);
  const summarize = (candidate: LedgerOrder, debit: ReturnType<typeof record>) => summarizeDemoLedger([candidate],
    new Map([[buyerRef, buyerEvidence], [candidate.supplier_tx!, evidenceFor(debit)]]), from, to, counterparties);
  const reconciled = summarize(scoutbook, purchase);
  assert.equal(reconciled.orders[0].subcontractKind, "scoutbook_feed");
  assert.equal(reconciled.totals.recognizedTestnetReceipts, "2000000");
  assert.equal(reconciled.totals.supplierDebits, "1000000");
  assert.deepEqual(reconciled.independentTestnetWork.reconciledOrderIds, [order.id]);
  assert.equal(reconciled.orders[0].economics.status, "reconciled");

  const cases = [
    { candidate: scoutbook, debit: { ...purchase, transfers: [{ account: seller, amount: -1_000_000 },
      { account: supplierPayTo, amount: 1_000_000 }] } },
    { candidate: { ...scoutbook, supplier_tx: supplierRef }, debit: { ...purchase, transaction_id: supplierRef } },
    { candidate: scoutbook, debit: { ...purchase, token_transfers: [{ account: scoutbookPayTo, amount: 1, token_id: vouchAsset }] } },
    { candidate: { ...scoutbook, pair: "BTC-USD" }, debit: purchase },
    { candidate: { ...scoutbook, subcontract_kind: null }, debit: purchase },
    { candidate: { ...scoutbook, supplier_budget: "999999" }, debit: purchase },
    { candidate: scoutbook, debit: { ...purchase, consensus_timestamp: (start + 31) + ".000000000" } },
  ];
  for (const { candidate, debit } of cases) {
    const report = summarize(candidate, debit);
    assert.equal(report.totals.recognizedTestnetReceipts, "0");
    assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, []);
    assert.match(report.reconciliation.unresolved.find(issue => issue.role === "delivery")?.reason ?? "", /Scoutbook purchase/);
  }
});

test("reconciles a Vouch delivery and a refund without converting test USDC into HBAR", () => {
  const purchase = {
    ...record(supplierRef, 2, [], 300_000),
    token_transfers: [
      { account: seller, amount: -4000, token_id: vouchAsset },
      { account: vouchRecipient, amount: 4000, token_id: vouchAsset },
    ],
  };
  const candidate = { ...order, pair: "BTC-USD", supplier_provider: "vouch" as const, supplier_spend_atomic: "4000" };
  const evidence = new Map([[buyerRef, buyerEvidence], [supplierRef, evidenceFor(purchase)],
    [refundRef, evidenceFor(record(refundRef, 3, [[seller, -2_500_000], [buyer, 2_000_000]], 500_000))]]);
  const counterparties = new Map([[order.id, "independent-attested"]] as const);
  const report = summarizeDemoLedger([candidate], evidence, from, to, counterparties);
  const economics = {
    status: "mixed-assets", earnedTinybars: "2000000", sellerFeesTinybars: "0", refundPrincipalTinybars: "0",
    hbarNetMovementTinybars: "2000000", supplierTestUsdcAtomic: "4000", supplierAsset: vouchAsset,
    contributionBeforeOperatingCostsTinybars: null,
  };
  assert.deepEqual(report.orders[0].economics, economics);
  assert.equal(report.mixedAssetCashFlows.reconciledOrders, 1);
  assert.equal(report.mixedAssetCashFlows.supplierTestUsdcAtomic, "4000");
  assert.equal(report.mixedAssetCashFlows.hbarNetMovementTinybars, "2000000");
  assert.equal(report.orderContribution.beforeOperatingCostsTinybars, null);
  assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, [order.id]);
  assert.match(report.orders[0].entries[1].hashScan, /hashscan\.io\/testnet\/transaction/);

  const mixed = summarizeDemoLedger([{ ...candidate, subcontract_kind: "mixed_work", supplier_budget: "1000000",
    has_mixed_lookup_results: true }], evidence, from, to, counterparties);
  assert.deepEqual(mixed.orders[0].economics, economics);
  assert.deepEqual(mixed.independentTestnetWork.reconciledOrderIds, [order.id]);

  const refund = summarizeDemoLedger([{ ...candidate, status: "refunded", refund_tx: refundRef,
    has_delivery_result: false, refund_amount: "2000000", refund_fee: "500000",
  }], evidence, from, to, counterparties);
  assert.deepEqual(refund.orders[0].economics, { ...economics, earnedTinybars: "0",
    refundPrincipalTinybars: "2000000", hbarNetMovementTinybars: "-500000", sellerFeesTinybars: "500000" });
  assert.deepEqual(refund.independentTestnetWork.reconciledOrderIds, []);

  const partial = summarizeDemoLedger([candidate], evidence, new Date(from.getTime() + 2000), to, counterparties);
  assert.equal(partial.orders[0].economics.status, "incomplete-evidence");
  assert.equal(partial.mixedAssetCashFlows.reconciledOrders, 0);
  assert.equal(partial.mixedAssetCashFlows.supplierTestUsdcAtomic, "0");
  assert.deepEqual(partial.independentTestnetWork.reconciledOrderIds, []);

  const unexpectedHbar = evidenceFor({ ...purchase, transfers: [{ account: seller, amount: -1 }] });
  evidence.set(supplierRef, unexpectedHbar);
  const mismatched = summarizeDemoLedger([candidate], evidence, from, to, counterparties);
  assert.equal(mismatched.orders[0].economics.status, "incomplete-evidence");
  assert.equal(mismatched.mixedAssetCashFlows.reconciledOrders, 0);
  assert.equal(mismatched.reconciliation.completeForRecordedReferences, false);
  assert.deepEqual(mismatched.independentTestnetWork.reconciledOrderIds, []);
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
  assert.deepEqual(report.orders[0].economics, {
    status: "reconciled", earnedTinybars: "0", supplierSpendTinybars: "1000000",
    refundPrincipalTinybars: "2000000", sellerFeesTinybars: "500000", contributionBeforeOperatingCostsTinybars: "-1500000",
  });
  assert.equal(report.orderContribution.beforeOperatingCostsTinybars, "-1500000");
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

test("known builder wallets override accidental independent attestations", () => {
  const counterparties = new Map([[order.id, "independent-attested" as const]]);
  const evidence = new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence]]);
  assert.ok(order.buyer_account);
  const report = summarizeDemoLedger([order], evidence, from, to, counterparties, new Set([order.buyer_account]));
  assert.equal(report.orders[0].counterparty, "builder-controlled");
  assert.equal(report.totals.builderControlledTestnetReceipts, order.amount);
  assert.equal(report.totals.independentAttestedTestnetReceipts, "0");
  assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, []);
});

test("independent work requires delivered output and both matching payments", () => {
  const counterparties = new Map([[order.id, "independent-attested" as const]]);
  const evidence = new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence]]);
  const report = summarizeDemoLedger([order], evidence, from, to, counterparties);
  assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, [order.id]);
  const noResult = summarizeDemoLedger([{ ...order, has_delivery_result: false }], evidence, from, to, counterparties);
  assert.equal(noResult.orders[0].economics.status, "incomplete-evidence");
  assert.equal(noResult.totals.independentAttestedTestnetReceipts, "0");
  assert.match(noResult.reconciliation.unresolved[0].reason, /no saved result/);
  assert.deepEqual(noResult.independentTestnetWork.reconciledOrderIds, []);
  const noSupplier = summarizeDemoLedger([{ ...order, supplier_tx: null }], evidence, from, to, counterparties);
  assert.deepEqual(noSupplier.independentTestnetWork.reconciledOrderIds, []);
  assert.equal(noSupplier.orders[0].economics.status, "incomplete-evidence");
  assert.equal(noSupplier.orderContribution.beforeOperatingCostsTinybars, null);

  const partialWindow = summarizeDemoLedger([order], evidence, new Date(from.getTime() + 2000), to, counterparties);
  assert.equal(partialWindow.orders[0].economics.status, "incomplete-evidence");
  assert.equal(partialWindow.orderContribution.beforeOperatingCostsTinybars, null);
  evidence.set(supplierRef, null);
  const unresolved = summarizeDemoLedger([order], evidence, from, to, counterparties);
  assert.deepEqual(unresolved.independentTestnetWork.reconciledOrderIds, []);
});

test("uses the durable delivery timestamp for period recognition and flags legacy receipts", () => {
  const evidence = new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence]]);
  const classification = new Map([[order.id, "independent-attested"]] as const);
  const delivered = summarizeDemoLedger([{ ...order, updated_at: new Date(to.getTime() + 1000) }],
    evidence, from, to, classification);
  assert.equal(delivered.totals.recognizedTestnetReceipts, "2000000");
  assert.deepEqual(delivered.independentTestnetWork.reconciledOrderIds, [order.id]);
  assert.equal(delivered.orders[0].deliveredAt, order.delivered_at?.toISOString());

  const legacy = summarizeDemoLedger([{ ...order, delivered_at: null }], evidence, from, to, classification);
  assert.equal(legacy.totals.buyerPayments, "2000000");
  assert.equal(legacy.totals.recognizedTestnetReceipts, "0");
  assert.deepEqual(legacy.independentTestnetWork.reconciledOrderIds, []);
  assert.match(legacy.reconciliation.unresolved[0].reason, /no delivery timestamp/);
});

const extraRef = buyer + "-" + start + "-000000005";
const extraRefundRef = seller + "-" + start + "-000000006";
const extra = {
  order_id: order.id, transaction_id: extraRef, seller, buyer, amount: "2000000",
  consensus_at: (start + 5) + ".000000000", recorded_at: new Date(from.getTime() + 6000),
  refund_tx: null, refund_fee: null,
} satisfies LedgerUnmatchedEvmTransfer;
const extraPayment = { ...record(extraRef, 5, [[buyer, -2_030_000], [seller, 2_000_000]], 30_000),
  name: "ETHEREUMTRANSACTION" };
const extraRefund = record(extraRefundRef, 6, [[buyer, 2_000_000], [seller, -2_080_000]], 80_000);

test("separates unmatched deposits, confirmed refunds and seller-paid fees from earned receipts", () => {
  const indexed = new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence],
    [extraRef, evidenceFor(extraPayment)], [extraRefundRef, evidenceFor(extraRefund)]]);
  const counterparties = new Map([[order.id, "independent-attested"] as const]);
  const pending = summarizeDemoLedger([order], indexed, from, to, counterparties, new Set(), [extra]);
  assert.equal(pending.totals.buyerPayments, "2000000");
  assert.equal(pending.totals.unmatchedEvmDeposits, "2000000");
  assert.equal(pending.totals.unmatchedEvmDepositsInPeriodWithNoRecordedRefundAsOfExport, "2000000");
  assert.equal(pending.totals.sellerNetTransferMovement, "3000000");
  assert.equal(pending.unmatchedEvmTransfers[0].recordedDispositionAsOfExport, "pending");
  assert.deepEqual(pending.independentTestnetWork.reconciledOrderIds, [order.id]);
  assert.equal(pending.orders[0].economics.status, "incomplete-evidence");

  const refunded = summarizeDemoLedger([order], indexed, from, to, counterparties, new Set(),
    [{ ...extra, refund_tx: extraRefundRef, refund_fee: "80000" }]);
  assert.equal(refunded.totals.recognizedTestnetReceipts, "2000000");
  assert.equal(refunded.totals.realRevenue, "0");
  assert.equal(refunded.totals.unmatchedEvmDepositsInPeriodWithNoRecordedRefundAsOfExport, "0");
  assert.equal(refunded.totals.unmatchedEvmRefundPrincipal, "2000000");
  assert.equal(refunded.totals.sellerNetworkFees, "80000");
  assert.equal(refunded.totals.sellerNetTransferMovement, "920000");
  assert.equal(refunded.reconciliation.completeForRecordedReferences, true);
  assert.deepEqual(refunded.unmatchedEvmTransfers[0].entries.map(entry => entry.role),
    ["unmatched-evm-deposit", "unmatched-evm-refund"]);
  assert.match(refunded.unmatchedEvmTransfers[0].entries[1].hashScan, /hashscan\.io\/testnet\/transaction\//);
  assert.doesNotMatch(JSON.stringify(refunded), /"0\.0\.222"/);
});

test("does not double-count an indexed transfer referenced both by an order and as unmatched", () => {
  const indexed = new Map([[extraRef, evidenceFor(extraPayment)], [supplierRef, supplierEvidence]]);
  const duplicated = summarizeDemoLedger([{ ...order, payment_tx: extraRef }], indexed, from, to, new Map(), new Set(), [extra]);
  assert.equal(duplicated.totals.buyerPayments, "2000000");
  assert.equal(duplicated.totals.unmatchedEvmDeposits, "0");
  assert.equal(duplicated.totals.recognizedTestnetReceipts, "0");
  assert.equal(duplicated.totals.externallyPaidNetworkFees, "330000");
  assert.equal(duplicated.totals.sellerNetTransferMovement, "1000000");
  assert.equal(duplicated.reconciliation.completeForRecordedReferences, false);
  assert.ok(duplicated.reconciliation.unresolved.some(issue => /appeared more than once/.test(issue.reason)));
});

test("uses consensus windows and leaves an unmatched refund unreconciled when its indexed value differs", () => {
  const wrongRefund = evidenceFor(record(extraRefundRef, 6, [[buyer, 1_800_000], [seller, -1_880_000]], 80_000));
  const indexed = new Map([[extraRef, evidenceFor(extraPayment)], [extraRefundRef, wrongRefund]]);
  const disputed = summarizeDemoLedger([], indexed, new Date(from.getTime() + 6000), to, new Map(), new Set(),
    [{ ...extra, refund_tx: extraRefundRef, refund_fee: "80000" }]);
  assert.equal(disputed.totals.unmatchedEvmDeposits, "0");
  assert.equal(disputed.totals.unmatchedEvmRefundPrincipal, "0");
  assert.equal(disputed.totals.sellerNetworkFees, "80000");
  assert.equal(disputed.totals.sellerNetTransferMovement, "-80000");
  assert.equal(disputed.reconciliation.unresolved[0].role, "unmatched-evm-refund");
});

test("reconciles archived failed refunds and the successful replacement without counting principal twice", () => {
  const failed = {
    ...record(failedRefundRef, 3, [[seller, -50_000], ["0.0.1", 50_000]], 50_000, "INSUFFICIENT_PAYER_BALANCE"),
    scheduled: false, token_transfers: [], nft_transfers: [],
  };
  const replacement = record(refundRef, 4, [[seller, -2_080_000], [buyer, 2_000_000]], 80_000);
  const history = { order_id: order.id, transaction_id: failedRefundRef, fee: "50000", consensus_at: failed.consensus_timestamp,
    failure_code: failed.result, replacement_tx: refundRef };
  const recorded = { ...order, status: "refunded" as const, refund_tx: refundRef, refund_amount: "2000000",
    refund_fee: "80000", failedRefunds: [history] };
  const evidence = new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence],
    [refundRef, evidenceFor(replacement)], [failedRefundRef, evidenceFor(failed)]]);
  const report = summarizeDemoLedger([recorded], evidence, from, to, new Map());
  assert.equal(report.totals.refundPrincipal, "2000000");
  assert.equal(report.totals.sellerNetworkFees, "130000");
  assert.equal(report.totals.sellerNetTransferMovement, "-1130000");
  assert.equal(report.reconciliation.completeForRecordedReferences, true);
  assert.equal(report.orders[0].entries.filter(entry => entry.role === "refund").length, 2);
  assert.ok(report.orders[0].entries.some(entry => "archivedFailedRefund" in entry));

  const waiting = summarizeDemoLedger([{ ...recorded, status: "needs_review", refund_tx: failedRefundRef,
    refund_fee: "0", refund_amount: "0" }], evidence, from, to, new Map());
  assert.equal(waiting.totals.sellerNetworkFees, "50000");
  assert.equal(waiting.totals.refundPrincipal, "0");
  assert.equal(waiting.reconciliation.completeForRecordedReferences, true);
});

const fixtureDatabase = process.env.TASKROUTE_TEST_DATABASE_URL;
test("exact-order and paginated ledger exports work with over one thousand orders", { skip: !fixtureDatabase }, async () => {
  const schema = "ledger_test_" + randomUUID().replaceAll("-", "");
  const fixtureUrl = new URL(fixtureDatabase!);
  fixtureUrl.searchParams.set("options", "-c search_path=" + schema);
  const db = new Pool({ connectionString: fixtureDatabase });
  try {
    await db.query("CREATE SCHEMA " + schema);
    await db.query("CREATE TABLE " + schema + ".taskroute_orders " +
      "(id uuid PRIMARY KEY, pair text, status text, amount bigint, pay_to text, buyer_account text, payment_tx text," +
      "settlement_verified boolean, supplier_tx text, supplier_intent bigint, supplier_cost bigint, refund_tx text," +
      "refund_amount bigint, refund_fee bigint, updated_at timestamptz)");
    await db.query("INSERT INTO " + schema + ".taskroute_orders " +
      "SELECT ('00000000-0000-0000-0000-' || lpad(n::text,12,'0'))::uuid,'ETH-USD','settling',2000000,$1,NULL," +
      "'invalid-fixture-' || n,false,NULL,0,0,NULL,0,0,$2 FROM generate_series(1,1001) AS n",
      [seller, from]);
    const invoke = promisify(execFile);
    const exportLedger = async (...args: string[]) => JSON.parse((await invoke(process.execPath,
      ["--import", "tsx", "scripts/export-demo-ledger.ts", "--seller", seller, "--from", from.toISOString(),
        "--to", to.toISOString(), ...args],
      { env: { ...process.env, DATABASE_URL: fixtureUrl.toString() }, maxBuffer: 4 * 1024 * 1024 },
    )).stdout);
    const selectedOrder = "00000000-0000-0000-0000-000000001001";
    const pgModule = pathToFileURL(createRequire(resolve("package.json")).resolve("pg")).href;
    const preload = "data:text/javascript," + encodeURIComponent(`
      import pg from ${JSON.stringify(pgModule)};
      const connect = pg.Pool.prototype.connect;
      let first = true;
      pg.Pool.prototype.connect = function (...args) {
        if (first) {
          first = false;
          process.stderr.write("Injected ledger connection timeout\\n");
          return Promise.reject(Error("Connection terminated due to connection timeout"));
        }
        return connect.apply(this, args);
      };
    `);
    const retried = await invoke(process.execPath,
      ["--import", "tsx", "--import", preload, "scripts/export-demo-ledger.ts", "--seller", seller,
        "--from", from.toISOString(), "--to", to.toISOString(), "--order", selectedOrder],
      { env: { ...process.env, DATABASE_URL: fixtureUrl.toString() }, maxBuffer: 4 * 1024 * 1024 });
    assert.match(retried.stderr, /Injected ledger connection timeout/);
    const selected = JSON.parse(retried.stdout);
    assert.equal(selected.selectedOrder, selectedOrder);
    assert.deepEqual(selected.orders.map((entry: { orderId: string }) => entry.orderId), [selectedOrder]);
    const full = await exportLedger();
    assert.equal(full.orders.length, 1001);
    assert.equal(full.reconciliation.unresolved.length, 1001);
    assert.deepEqual(full.unmatchedEvmTransfers, []);

    // Legacy unmatched ledgers may predate the optional refund columns.
    await db.query("CREATE TABLE " + schema + ".taskroute_evm_unmatched " +
      "(order_id uuid, transaction_id text PRIMARY KEY, seller text, buyer text, amount bigint, " +
      "consensus_at text, recorded_at timestamptz)");
    await db.query("INSERT INTO " + schema + ".taskroute_evm_unmatched VALUES " +
      "($1,'invalid-first-deposit',$2,$3,2000000,$4,$5), " +
      "($6,'invalid-other-deposit',$2,$3,2000000,$4,$5)", [selectedOrder, seller, buyer,
      extra.consensus_at, from, "00000000-0000-0000-0000-000000000009"]);
    const selectedWithUnmatched = await exportLedger("--order", selectedOrder);
    assert.deepEqual(selectedWithUnmatched.unmatchedEvmTransfers.map((entry: { orderId: string }) => entry.orderId), [selectedOrder]);
    assert.deepEqual(selectedWithUnmatched.reconciliation.unresolved.map((entry: { role: string }) => entry.role),
      ["buyer", "unmatched-evm-deposit"]);

    await db.query("CREATE TABLE " + schema + ".taskroute_failed_refunds " +
      "(order_id uuid, transaction_id text PRIMARY KEY, fee bigint, consensus_at text, failure_code text,replacement_tx text)");
    await db.query("INSERT INTO " + schema + ".taskroute_failed_refunds VALUES ($1,'invalid-archived-refund',10000,$2," +
      "'TRANSACTION_EXPIRED',NULL)", [selectedOrder, extra.consensus_at]);
    const archivedLedger = await exportLedger("--order", selectedOrder);
    assert.deepEqual(archivedLedger.reconciliation.unresolved.map((entry: { role: string }) => entry.role),
      ["buyer", "refund", "unmatched-evm-deposit"]);

    const otherOrder = "00000000-0000-0000-0000-000000000009";
    await db.query("ALTER TABLE " + schema + ".taskroute_orders ADD COLUMN subcontract_kind text");
    await db.query("UPDATE " + schema + ".taskroute_orders SET subcontract_kind='market_brief' WHERE id=ANY($1::uuid[])",
      [[selectedOrder, otherOrder]]);
    await db.query("CREATE TABLE " + schema + ".taskroute_supplier_attempts " +
      "(transaction_id text PRIMARY KEY, order_id uuid, provider text, budgeted_tinybars bigint, status text, validated_result jsonb)");
    await db.query("CREATE TABLE " + schema + ".taskroute_subcontracts " +
      "(order_id uuid, position smallint, budget_tinybars bigint, transaction_id text, PRIMARY KEY(order_id, position))");
    await db.query("INSERT INTO " + schema + ".taskroute_supplier_attempts VALUES " +
      "('invalid-first-input',$1,'oracle7',1000000,'confirmed','{}'), " +
      "('invalid-other-input',$2,'rhizo',7000000,'confirmed','{}')", [selectedOrder, otherOrder]);
    await db.query("INSERT INTO " + schema + ".taskroute_subcontracts VALUES " +
      "($1,1,1000000,'invalid-first-input'), ($1,2,7000000,NULL), ($2,2,7000000,'invalid-other-input')", [selectedOrder, otherOrder]);
    const selectedComposite = await exportLedger("--order", selectedOrder);
    assert.equal(selectedComposite.orders.length, 1);
    assert.equal(selectedComposite.orders[0].subcontractKind, "market_brief");
    assert.deepEqual(selectedComposite.orders[0].subcontracts.map((step: { position: number; validatedResult: boolean }) =>
      [step.position, step.validatedResult]), [[1, true], [2, false]]);
    assert.equal(selectedComposite.totals.recognizedTestnetReceipts, "0");

    const deliveryOrder = "00000000-0000-0000-0000-000000001002";
    await db.query("ALTER TABLE " + schema + ".taskroute_orders ADD COLUMN result jsonb, ADD COLUMN delivered_at timestamptz");
    await db.query("INSERT INTO " + schema + ".taskroute_orders " +
      "(id,pair,status,amount,pay_to,buyer_account,payment_tx,settlement_verified,supplier_tx,supplier_intent,supplier_cost," +
      "refund_amount,refund_fee,delivered_at,updated_at,result) VALUES ($1,'ETH-USD','delivered',2000000,$2,$3,$4,true,$5," +
      "1000000,1000000,0,0,$6,$6,$7)", [deliveryOrder, seller, buyer, buyerRef, supplierRef, order.delivered_at,
        JSON.stringify({ kind: "text", content: "  \n " })]);
    const mirrorFixture = "data:text/javascript," + encodeURIComponent(`
      const rows = ${JSON.stringify({ [buyerRef]: buyerTransfer, [supplierRef]: supplierTransfer })};
      globalThis.fetch = async url => Response.json({ transactions: [rows[new URL(url).pathname.split("/").at(-1)]] });
    `);
    const exportDelivery = async (indexed = mirrorFixture) => JSON.parse((await invoke(process.execPath,
      ["--import", "tsx", "--import", indexed, "scripts/export-demo-ledger.ts", "--seller", seller,
        "--from", from.toISOString(), "--to", to.toISOString(), "--order", deliveryOrder],
      { env: { ...process.env, DATABASE_URL: fixtureUrl.toString() }, maxBuffer: 4 * 1024 * 1024 },
    )).stdout);
    assert.match((await exportDelivery()).reconciliation.unresolved[0].reason, /no saved result/);
    await db.query("UPDATE " + schema + ".taskroute_orders SET result=$2 WHERE id=$1",
      [deliveryOrder, JSON.stringify({ kind: "text", content: "private-delivery-fixture" })]);
    const withDelivery = await exportDelivery();
    assert.equal(withDelivery.orders[0].economics.status, "reconciled");
    assert.doesNotMatch(JSON.stringify(withDelivery), /private-delivery-fixture/);

    await db.query("ALTER TABLE " + schema + ".taskroute_orders ADD COLUMN supplier_budget bigint, " +
      "ADD COLUMN mixed_lookups jsonb, ADD COLUMN mixed_lookup_results jsonb");
    const query = "private-catalog-query";
    const lookup = { kind: "catalog-search", network: "hedera:testnet", query, offers: 1, partial: false,
      csv: "endpoint,method,network,asset,header\r\nprivate-supplier-url,POST,hedera:testnet,HBAR,fixture\r\n" };
    const delivery = { kind: "text", content: "private-mixed-result", lookupResults: [lookup] };
    await db.query("UPDATE " + schema + ".taskroute_orders SET subcontract_kind='mixed_work',supplier_budget=1000000," +
      "mixed_lookups=$2,mixed_lookup_results=$3,result=$4 WHERE id=$1", [deliveryOrder,
        JSON.stringify([{ kind: "catalog-search", query }]), JSON.stringify([lookup]), JSON.stringify(delivery)]);
    const mixed = await exportDelivery();
    assert.equal(mixed.totals.recognizedTestnetReceipts, "2000000");
    assert.equal(mixed.orders[0].subcontractKind, "mixed_work");
    assert.doesNotMatch(JSON.stringify(mixed), /private-(?:catalog-query|supplier-url|mixed-result)/);
    await db.query("UPDATE " + schema + ".taskroute_orders SET result=$2 WHERE id=$1",
      [deliveryOrder, JSON.stringify({ ...delivery, lookupResults: [{ ...lookup, partial: true }] })]);
    const mixedWithMismatchedSnapshot = await exportDelivery();
    assert.equal(mixedWithMismatchedSnapshot.totals.recognizedTestnetReceipts, "0");
    assert.match(mixedWithMismatchedSnapshot.reconciliation.unresolved[0].reason, /no matching saved read-only lookup/);
    assert.doesNotMatch(JSON.stringify(mixedWithMismatchedSnapshot), /private-(?:catalog-query|supplier-url|mixed-result)/);
    await db.query("UPDATE " + schema + ".taskroute_orders SET result=$2 WHERE id=$1",
      [deliveryOrder, JSON.stringify({ kind: "text", content: "private-delivery-fixture" })]);

    const secondRef = sponsor + "-" + start + "-000000009";
    const secondPayment = record(secondRef, 3, [[seller, -400_000], [rhizoPayTo, 400_000]], 300_000);
    await db.query("ALTER TABLE " + schema + ".taskroute_subcontracts ADD COLUMN provider text, ADD COLUMN label text");
    await db.query("UPDATE " + schema + ".taskroute_orders SET subcontract_kind='composed_work',supplier_tx=NULL," +
      "supplier_cost=1400000,supplier_budget=1500000 WHERE id=$1", [deliveryOrder]);
    const supplierOutput = JSON.stringify({ kind: "text", content: "private-supplier-delivery" });
    await db.query("INSERT INTO " + schema + ".taskroute_supplier_attempts VALUES " +
      "($1,$3,'oracle7',1000000,'confirmed',$4),($2,$3,'rhizo',400000,'confirmed',$4)",
      [supplierRef, secondRef, deliveryOrder, supplierOutput]);
    await db.query("INSERT INTO " + schema + ".taskroute_subcontracts VALUES " +
      "($1,1,1000000,$2,'oracle7','private-step-title'),($1,2,500000,$3,'rhizo','private-step-title')",
      [deliveryOrder, supplierRef, secondRef]);
    const composedFixture = "data:text/javascript," + encodeURIComponent(`
      const rows = ${JSON.stringify({ [buyerRef]: buyerTransfer, [supplierRef]: supplierTransfer, [secondRef]: secondPayment })};
      globalThis.fetch = async url => Response.json({ transactions: [rows[new URL(url).pathname.split("/").at(-1)]] });
    `);
    const combined = await exportDelivery(composedFixture);
    assert.deepEqual(combined.orders[0].subcontracts.map((step: { plannedProvider: string; validatedResult: boolean }) =>
      [step.plannedProvider, step.validatedResult]), [["oracle7", true], ["rhizo", true]]);
    assert.equal(combined.orders[0].economics.supplierSpendTinybars, "1400000");
    assert.equal(combined.orders[0].economics.contributionBeforeOperatingCostsTinybars, "600000");
    assert.doesNotMatch(JSON.stringify(combined), /private-(?:step-title|supplier-delivery)/);
    await db.query("UPDATE " + schema + ".taskroute_supplier_attempts SET validated_result=$2 WHERE transaction_id=$1",
      [secondRef, JSON.stringify({ kind: "text", content: "  " })]);
    const blank = await exportDelivery(composedFixture);
    assert.equal(blank.orders[0].subcontracts[1].validatedResult, false);
    assert.equal(blank.totals.recognizedTestnetReceipts, "0");

    const scoutbookRef = scoutbookFeePayer + "-" + start + "-000000011";
    const rhizoRef = rhizoFeePayer + "-" + start + "-000000012";
    const scoutbookDebit = record(scoutbookRef, 2, [[seller, -1_000_000], [scoutbookPayTo, 1_000_000]], 300_000);
    const rhizoDebit = record(rhizoRef, 3, [[seller, -400_000], [rhizoPayTo, 400_000]], 300_000);
    const scoutbookSourceText = "Source: https://private-scoutbook-source.devpost.com";
    const scoutbookDelivery = { kind: "text", content: "private-delivered-brief", scoutbookSourceText };
    await db.query("ALTER TABLE " + schema + ".taskroute_orders ADD COLUMN deadline_at timestamptz, ADD COLUMN supplier_provider text");
    await db.query("ALTER TABLE " + schema + ".taskroute_subcontracts ADD COLUMN input_source text");
    await db.query("UPDATE " + schema + ".taskroute_orders SET subcontract_kind='composed_scoutbook', " +
      "pair='COMPOSED',supplier_provider='scoutbook',deadline_at=$2,result=$3 WHERE id=$1", [deliveryOrder, to, JSON.stringify(scoutbookDelivery)]);
    await db.query("INSERT INTO " + schema + ".taskroute_supplier_attempts VALUES " +
      "($1,$3,'scoutbook',1000000,'confirmed',$4),($2,$3,'rhizo',400000,'confirmed',$5)",
      [scoutbookRef, rhizoRef, deliveryOrder, JSON.stringify({ kind: "text", content: scoutbookSourceText }), supplierOutput]);
    await db.query("UPDATE " + schema + ".taskroute_subcontracts SET provider='scoutbook',transaction_id=$2 WHERE order_id=$1 AND position=1",
      [deliveryOrder, scoutbookRef]);
    await db.query("UPDATE " + schema + ".taskroute_subcontracts SET transaction_id=$2,input_source='prior_text' WHERE order_id=$1 AND position=2",
      [deliveryOrder, rhizoRef]);
    const sourceRows = JSON.stringify({ [buyerRef]: buyerTransfer, [scoutbookRef]: scoutbookDebit, [rhizoRef]: rhizoDebit });
    const scoutbookFixture = "data:text/javascript," + encodeURIComponent("const rows = " + sourceRows + "; " +
      'globalThis.fetch = async url => Response.json({ transactions: [rows[new URL(url).pathname.split("/").at(-1)]] });');
    const sourcedBrief = await exportDelivery(scoutbookFixture);
    assert.equal(sourcedBrief.orders[0].subcontractKind, "composed_scoutbook");
    assert.equal(sourcedBrief.orders[0].economics.contributionBeforeOperatingCostsTinybars, "600000");
    assert.deepEqual(sourcedBrief.orders[0].subcontracts.map((step: { usesPriorResult: boolean }) => step.usesPriorResult), [false, true]);
    assert.doesNotMatch(JSON.stringify(sourcedBrief), /private-(?:scoutbook-source|step-title|supplier-delivery|delivered-brief)/);
    await db.query("UPDATE " + schema + ".taskroute_orders SET result=$2 WHERE id=$1",
      [deliveryOrder, JSON.stringify({ ...scoutbookDelivery, scoutbookSourceText: "Changed source" })]);
    const unmatchedSource = await exportDelivery(scoutbookFixture);
    assert.equal(unmatchedSource.orders[0].subcontracts[0].validatedResult, false);
    assert.equal(unmatchedSource.totals.recognizedTestnetReceipts, "0");

    await db.query("UPDATE " + schema + ".taskroute_orders SET subcontract_kind='composed_independent_scoutbook', " +
      "supplier_provider='oracle7', result=$2 WHERE id=$1", [deliveryOrder, JSON.stringify(scoutbookDelivery)]);
    await db.query("UPDATE " + schema + ".taskroute_subcontracts SET provider='oracle7',input_source=NULL " +
      "WHERE order_id=$1 AND position=1", [deliveryOrder]);
    await db.query("UPDATE " + schema + ".taskroute_subcontracts SET provider='scoutbook',input_source=NULL " +
      "WHERE order_id=$1 AND position=2", [deliveryOrder]);
    await db.query("UPDATE " + schema + ".taskroute_supplier_attempts SET provider='oracle7',validated_result=$2 " +
      "WHERE transaction_id=$1", [scoutbookRef, supplierOutput]);
    await db.query("UPDATE " + schema + ".taskroute_supplier_attempts SET provider='scoutbook',validated_result=$2 " +
      "WHERE transaction_id=$1", [rhizoRef, JSON.stringify({ kind: "text", content: scoutbookSourceText })]);
    const independentRecords = JSON.stringify({ [buyerRef]: buyerTransfer,
      [scoutbookRef]: record(scoutbookRef, 2, [[seller, -1_000_000], [supplierPayTo, 1_000_000]], 300_000),
      [rhizoRef]: record(rhizoRef, 3, [[seller, -400_000], [scoutbookPayTo, 400_000]], 300_000) });
    const independentFixture = "data:text/javascript," + encodeURIComponent("const rows = " + independentRecords + "; " +
      'globalThis.fetch = async url => Response.json({ transactions: [rows[new URL(url).pathname.split("/").at(-1)]] });');
    const independent = await exportDelivery(independentFixture);
    assert.equal(independent.orders[0].subcontractKind, "composed_independent_scoutbook");
    assert.equal(independent.orders[0].economics.contributionBeforeOperatingCostsTinybars, "600000");
    assert.deepEqual(independent.orders[0].subcontracts.map((step: { provider: string }) => step.provider), ["oracle7", "scoutbook"]);
    assert.ok(independent.orders[0].subcontracts.every((step: object) => !("usesPriorResult" in step)));
    assert.doesNotMatch(JSON.stringify(independent), /private-(?:scoutbook-source|step-title|supplier-delivery|delivered-brief)/);
    await db.query("UPDATE " + schema + ".taskroute_orders SET result=$2 WHERE id=$1",
      [deliveryOrder, JSON.stringify({ ...scoutbookDelivery, scoutbookSourceText: "private-supplier-delivery" })]);
    const wrongSource = await exportDelivery(independentFixture);
    assert.equal(wrongSource.orders[0].subcontracts[1].validatedResult, false);
    assert.equal(wrongSource.totals.recognizedTestnetReceipts, "0");

    const mixedScoutbookDelivery = { ...delivery,
      content: "Open crypto contests and bounties\n\n" + scoutbookSourceText };
    await db.query("UPDATE " + schema + ".taskroute_orders SET subcontract_kind='mixed_work',pair='SCOUTBOOK'," +
      "supplier_provider='scoutbook',supplier_tx=$2,supplier_intent=1000000,supplier_cost=1000000," +
      "mixed_lookup_results=$3,result=$4 WHERE id=$1",
    [deliveryOrder, scoutbookRef, JSON.stringify([lookup]), JSON.stringify(mixedScoutbookDelivery)]);
    await db.query("UPDATE " + schema + ".taskroute_supplier_attempts SET provider='scoutbook',validated_result=$2 " +
      "WHERE transaction_id=$1", [scoutbookRef, JSON.stringify(mixedScoutbookDelivery)]);
    const mixedShortlist = await exportDelivery(scoutbookFixture);
    assert.equal(mixedShortlist.orders[0].subcontractKind, "mixed_work");
    assert.equal(mixedShortlist.totals.recognizedTestnetReceipts, "2000000");
    assert.equal(mixedShortlist.orders[0].economics.contributionBeforeOperatingCostsTinybars, "1000000");
    assert.doesNotMatch(JSON.stringify(mixedShortlist), /private-(?:scoutbook-source|catalog-query|supplier-url)/);
    await db.query("UPDATE " + schema + ".taskroute_orders SET result=$2 WHERE id=$1",
      [deliveryOrder, JSON.stringify({ ...mixedScoutbookDelivery, content: mixedScoutbookDelivery.content + " changed" })]);
    const mismatchedMixedShortlist = await exportDelivery(scoutbookFixture);
    assert.equal(mismatchedMixedShortlist.totals.recognizedTestnetReceipts, "0");
    assert.match(mismatchedMixedShortlist.reconciliation.unresolved[0].reason, /no matching saved Scoutbook result/);
  } finally {
    await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await db.end();
  }
});

test("recognizes a composite sale only after the buyer and both distinct suppliers reconcile", () => {
  const secondRef = sponsor + "-" + start + "-000000008";
  const oracleStep = {
    order_id: order.id, position: 1, budget_tinybars: "1000000",
    transaction_id: supplierRef, provider: "oracle7", attempted_tinybars: "1000000",
    status: "confirmed" as const, has_validated_result: true,
  };
  const rhizoStep = {
    ...oracleStep, position: 2, budget_tinybars: "7000000", transaction_id: secondRef,
    provider: "rhizo", attempted_tinybars: "6900000",
  };
  const composite: LedgerOrder = {
    ...order, pair: "ETH-USD-BRIEF", amount: "10000000", supplier_tx: null,
    supplier_intent: "0", supplier_cost: "7900000", subcontract_kind: "market_brief",
    subcontracts: [oracleStep, rhizoStep],
  };
  const payment = evidenceFor(record(buyerRef, 1, [[buyer, -10_000_000], [seller, 10_000_000]], 400_000));
  const success = evidenceFor(record(secondRef, 3, [[seller, -6_900_000], [rhizoPayTo, 6_900_000]], 300_000));
  const counterparties = new Map([[order.id, "independent-attested"]] as const);
  const summarize = (candidate: LedgerOrder, second: typeof success) => summarizeDemoLedger([candidate],
    new Map([[buyerRef, payment], [supplierRef, supplierEvidence], [secondRef, second]]), from, to, counterparties);
  const delivered = summarize(composite, success);
  assert.equal(delivered.totals.recognizedTestnetReceipts, "10000000");
  assert.equal(delivered.totals.supplierDebits, "7900000");
  assert.deepEqual(delivered.independentTestnetWork.reconciledOrderIds, [order.id]);
  assert.deepEqual(delivered.orders[0].entries.map(entry => entry.role), ["buyer", "supplier", "supplier"]);
  assert.deepEqual(delivered.orders[0].entries.filter(entry => entry.role === "supplier").map(entry => ({
    position: "position" in entry ? entry.position : undefined, provider: "provider" in entry ? entry.provider : undefined,
  })), [{ position: 1, provider: "oracle7" }, { position: 2, provider: "rhizo" }]);
  assert.equal(delivered.reconciliation.completeForRecordedReferences, true);

  const missing = summarize(composite, null);
  assert.equal(missing.totals.supplierDebits, "1000000");
  assert.equal(missing.totals.recognizedTestnetReceipts, "0");
  assert.deepEqual(missing.independentTestnetWork.reconciledOrderIds, []);
  assert.match(missing.reconciliation.unresolved[0].reason, /two distinct reconciled subcontract purchases/);

  const failed = summarize({ ...composite, supplier_cost: "1000000",
    subcontracts: [oracleStep, { ...rhizoStep, status: "failed", has_validated_result: false }] },
  evidenceFor(record(secondRef, 3, [], 300_000, "INSUFFICIENT_PAYER_BALANCE")));
  assert.equal(failed.totals.supplierDebits, "1000000");
  assert.equal(failed.totals.externallyPaidNetworkFees, "1000000");
  assert.equal(failed.totals.recognizedTestnetReceipts, "0");
  assert.deepEqual(failed.independentTestnetWork.reconciledOrderIds, []);

  const duplicated = summarize({ ...composite, subcontracts: [oracleStep, { ...rhizoStep, transaction_id: supplierRef }] }, success);
  assert.equal(duplicated.totals.supplierDebits, "1000000");
  assert.equal(duplicated.totals.recognizedTestnetReceipts, "0");
  assert.deepEqual(duplicated.independentTestnetWork.reconciledOrderIds, []);
});


test("reconciles two ordered purchases from one planned provider and rejects inconsistent composed evidence", () => {
  const secondRef = sponsor + "-" + start + "-000000010";
  const first = {
    order_id: order.id, position: 1, budget_tinybars: "1500000", transaction_id: supplierRef,
    provider: "rhizo", planned_provider: "rhizo", attempted_tinybars: "1000000",
    status: "confirmed" as const, has_validated_result: true,
  };
  const second = { ...first, position: 2, budget_tinybars: "2500000", transaction_id: secondRef,
    attempted_tinybars: "2000000" };
  const composed: LedgerOrder = {
    ...order, pair: "COMPOSED", amount: "5000000", supplier_tx: null,
    supplier_intent: "0", supplier_cost: "3000000", supplier_budget: "4000000",
    subcontract_kind: "composed_work", subcontracts: [first, second],
  };
  const buyerPayment = evidenceFor(record(buyerRef, 1, [[buyer, -5_000_000], [seller, 5_000_000]], 400_000));
  const firstPayment = evidenceFor(record(supplierRef, 2, [[seller, -1_000_000], [rhizoPayTo, 1_000_000]], 300_000));
  const secondTransfer = record(secondRef, 3, [[seller, -2_000_000], [rhizoPayTo, 2_000_000]], 300_000);
  const summarize = (candidate: LedgerOrder, transfer: ReturnType<typeof record> = secondTransfer) => summarizeDemoLedger(
    [candidate], new Map([[buyerRef, buyerPayment], [supplierRef, firstPayment], [secondRef, evidenceFor(transfer)]]),
    from, to, new Map([[order.id, "independent-attested"]]),
  );

  const valid = summarize(composed);
  assert.equal(valid.reconciliation.completeForRecordedReferences, true);
  assert.deepEqual(valid.independentTestnetWork.reconciledOrderIds, [order.id]);
  assert.equal(valid.orders[0].subcontractKind, "composed_work");
  assert.deepEqual(valid.orders[0].subcontracts?.map(step => [step.position, step.plannedProvider, step.transactionId]),
    [[1, "rhizo", supplierRef], [2, "rhizo", secondRef]]);
  assert.deepEqual(valid.orders[0].economics, {
    status: "reconciled", earnedTinybars: "5000000", supplierSpendTinybars: "3000000",
    refundPrincipalTinybars: "0", sellerFeesTinybars: "0", contributionBeforeOperatingCostsTinybars: "2000000",
  });

  const invalid = [
    summarize({ ...composed, subcontracts: [first, { ...second, planned_provider: "oracle7" }] }),
    summarize({ ...composed, subcontracts: [first, { ...second, transaction_id: supplierRef }] }),
    summarize({ ...composed, supplier_budget: "3900000" }),
    summarize({ ...composed, subcontracts: [first, { ...second, budget_tinybars: "1900000" }], supplier_budget: "3400000" }),
    summarize(composed, { ...secondTransfer, consensus_timestamp: (start + 1) + ".500000000" }),
    summarize(composed, { ...secondTransfer, transfers: [
      { account: seller, amount: -2_000_000 }, { account: supplierPayTo, amount: 2_000_000 },
    ] }),
  ];
  const mixedTransfer = { ...secondTransfer, token_transfers: [{ token_id: vouchAsset, amount: -1, account: seller }] };
  invalid.push(summarize(composed, mixedTransfer));
  assert.equal(invalid[invalid.length - 1].totals.supplierDebits, "1000000");
  for (const report of invalid) {
    assert.equal(report.reconciliation.completeForRecordedReferences, false);
    assert.equal(report.totals.recognizedTestnetReceipts, "0");
    assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, []);
  }
});

test("a dependent Scoutbook brief requires the ordered, timely, verified paid handoff", () => {
  const firstRef = scoutbookFeePayer + "-" + start + "-000000011";
  const secondRef = rhizoFeePayer + "-" + start + "-000000012";
  const first = { order_id: order.id, position: 1, budget_tinybars: "1000000", transaction_id: firstRef,
    provider: "scoutbook", planned_provider: "scoutbook", attempted_tinybars: "1000000", status: "confirmed" as const,
    has_validated_result: true };
  const second = { ...first, position: 2, budget_tinybars: "500000", transaction_id: secondRef,
    provider: "rhizo", planned_provider: "rhizo", attempted_tinybars: "400000", input_source: "prior_text" };
  const composed: LedgerOrder = { ...order, pair: "COMPOSED", supplier_provider: "scoutbook", supplier_tx: null,
    supplier_cost: "1400000", supplier_budget: "1500000", subcontract_kind: "composed_scoutbook",
    deadline_at: to, subcontracts: [first, second] };
  const firstDebit = record(firstRef, 2, [[seller, -1_000_000], [scoutbookPayTo, 1_000_000]], 300_000);
  const secondDebit = record(secondRef, 3, [[seller, -400_000], [rhizoPayTo, 400_000]], 300_000);
  const summarize = (candidate: LedgerOrder, latter = secondDebit) => summarizeDemoLedger([candidate], new Map([
    [buyerRef, buyerEvidence], [firstRef, evidenceFor(firstDebit)], [secondRef, evidenceFor(latter)],
  ]), from, to, new Map([[order.id, "independent-attested"]]));
  const delivered = summarize(composed);
  assert.equal(delivered.totals.recognizedTestnetReceipts, "2000000");
  assert.equal(delivered.totals.supplierDebits, "1400000");
  assert.equal(delivered.orders[0].economics.status, "reconciled");
  assert.deepEqual(delivered.independentTestnetWork.reconciledOrderIds, [order.id]);
  const rejected = [
    summarize({ ...composed, deadline_at: new Date(from.getTime() + 10_000) }),
    summarize({ ...composed, subcontracts: [first, { ...second, input_source: null }] }),
    summarize({ ...composed, subcontracts: [first, { ...second, planned_provider: "scoutbook" }] }),
    summarize({ ...composed, subcontracts: [first, { ...second, status: "pending", has_validated_result: false }] }),
    summarize(composed, { ...secondDebit, consensus_timestamp: firstDebit.consensus_timestamp }),
  ];
  for (const report of rejected) {
    assert.equal(report.totals.recognizedTestnetReceipts, "0");
    assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, []);
    assert.ok(report.reconciliation.unresolved.some(issue => issue.role === "delivery"));
  }
});


test("independent Scoutbook composition recognizes either position and rejects dependency or wrong recipient", () => {
  const firstRef = scoutbookFeePayer + "-" + start + "-000000011";
  const secondRef = rhizoFeePayer + "-" + start + "-000000012";
  const payTo = { scoutbook: scoutbookPayTo, oracle7: supplierPayTo, rhizo: rhizoPayTo };
  type Provider = keyof typeof payTo;
  function summary(providers: [Provider, Provider], secondRecipient = payTo[providers[1]], dependent = false) {
    const [first, second] = providers;
    const row: LedgerOrder = {
      ...order, pair: "COMPOSED", supplier_provider: first, supplier_tx: null, supplier_cost: "1400000",
      supplier_budget: "1500000", subcontract_kind: "composed_independent_scoutbook", deadline_at: to,
      subcontracts: [{
        order_id: order.id, position: 1, budget_tinybars: "1000000", transaction_id: firstRef,
        provider: first, planned_provider: first, attempted_tinybars: "1000000", status: "confirmed",
        has_validated_result: true,
      }, {
        order_id: order.id, position: 2, budget_tinybars: "500000", transaction_id: secondRef,
        provider: second, planned_provider: second, attempted_tinybars: "400000", status: "confirmed",
        input_source: dependent ? "prior_text" : null, has_validated_result: true,
      }],
    };
    const firstDebit = record(firstRef, 2, [[seller, -1_000_000], [payTo[first], 1_000_000]], 300_000);
    const secondDebit = record(secondRef, 3, [[seller, -400_000], [secondRecipient, 400_000]], 300_000);
    return summarizeDemoLedger([row], new Map([[buyerRef, buyerEvidence], [firstRef, evidenceFor(firstDebit)],
      [secondRef, evidenceFor(secondDebit)]]), from, to, new Map([[order.id, "independent-attested"]]));
  }
  for (const providers of [["scoutbook", "oracle7"], ["rhizo", "scoutbook"]] as [Provider, Provider][]) {
    const report = summary(providers);
    assert.equal(report.totals.recognizedTestnetReceipts, "2000000");
    assert.equal(report.orders[0].economics.status, "reconciled");
    assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, [order.id]);
    assert.deepEqual(report.orders[0].subcontracts?.map(step => step.provider), providers);
    assert.ok(report.orders[0].subcontracts?.every(step => !("usesPriorResult" in step)));
  }
  for (const report of [
    summary(["oracle7", "scoutbook"], rhizoPayTo),
    summary(["rhizo", "scoutbook"], scoutbookPayTo, true),
    summary(["scoutbook", "scoutbook"]),
    summary(["oracle7", "rhizo"]),
  ]) {
    assert.equal(report.totals.recognizedTestnetReceipts, "0");
    assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, []);
  }
});

test("conflicting attribution cannot turn a single payment into earned receipts on two orders", () => {
  const other = { ...order, id: "record-2", supplier_tx: null };
  const report = summarizeDemoLedger([order, other], new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence]]),
    from, to, new Map([[order.id, "independent-attested"], [other.id, "independent-attested"]]));
  assert.equal(report.totals.buyerPayments, "2000000");
  assert.equal(report.totals.recognizedTestnetReceipts, "0");
  assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, []);
});

test("an independent delivery requires a supplier transfer between buyer settlement and delivery", () => {
  for (const second of [0, 34]) {
    const wrongTime = evidenceFor(record(supplierRef, second, [[seller, -1_000_000], [supplierPayTo, 1_000_000]], 300_000));
    const report = summarizeDemoLedger([order], new Map([[buyerRef, buyerEvidence], [supplierRef, wrongTime]]),
      from, to, new Map([[order.id, "independent-attested"]]));
    assert.equal(report.totals.supplierDebits, "1000000");
    assert.deepEqual(report.independentTestnetWork.reconciledOrderIds, []);
    assert.ok(report.reconciliation.unresolved.some(issue => issue.role === "delivery"));
  }
});

test("conditional ledger recognizes a valid skip but requires a paid input for independent prize evidence", () => {
  const time = new Date(from.getTime() + 2_000).toISOString();
  const primary = { priceUsd: "50000", observedAt: time, retrievedAt: time, source: "Kraken BTC/USD spot trade" };
  const base = { ...order, pair: "BTC-USD", subcontract_kind: "conditional_market", supplier_budget: "1000000",
    conditional_policy: { direction: "below", thresholdUsd: "50000" } as const };
  const skipped: LedgerOrder = { ...base, supplier_tx: null, supplier_cost: "0", supplier_intent: "0",
    conditional_decision: { branch: "skip", primary }, conditional_outcome: "no-trigger" };
  const buyerClass = new Map([[order.id, "independent-attested" as const]]);
  const evidence = new Map([[buyerRef, buyerEvidence], [supplierRef, supplierEvidence]]);
  const skipReport = summarizeDemoLedger([skipped], evidence, from, to, buyerClass);
  assert.equal(skipReport.totals.recognizedTestnetReceipts, order.amount);
  assert.equal(skipReport.totals.supplierDebits, "0");
  assert.equal(skipReport.orderContribution.beforeOperatingCostsTinybars, order.amount);
  assert.deepEqual(skipReport.independentTestnetWork.reconciledOrderIds, []);

  const bought: LedgerOrder = { ...base, conditional_decision: { branch: "purchase", primary: { ...primary, priceUsd: "49500" } },
    conditional_confirmation: { ...primary, observedAt: null, priceUsd: "49000", source: "Oracle7 (Coinbase)" },
    conditional_outcome: "hold-for-review" };
  const paidReport = summarizeDemoLedger([bought], evidence, from, to, buyerClass);
  assert.equal(paidReport.orderContribution.beforeOperatingCostsTinybars, "1000000");
  assert.deepEqual(paidReport.independentTestnetWork.reconciledOrderIds, [order.id]);

  for (const observedAt of [new Date(from.getTime() - 130_000).toISOString(), new Date(from.getTime() - 31_000).toISOString()]) {
    const review = { ...bought, conditional_confirmation: { ...bought.conditional_confirmation!, observedAt } };
    assert.equal(summarizeDemoLedger([review], evidence, from, to, buyerClass).totals.recognizedTestnetReceipts, order.amount);
  }
  const confirmed: LedgerOrder = { ...bought, conditional_outcome: "both-reported-trigger",
    conditional_confirmation: { ...bought.conditional_confirmation!, observedAt: time } };
  assert.equal(summarizeDemoLedger([confirmed], evidence, from, to, buyerClass).totals.recognizedTestnetReceipts, order.amount);

  const incorrect = summarizeDemoLedger([{ ...bought, conditional_outcome: "both-reported-trigger" }], evidence, from, to, buyerClass);
  assert.equal(incorrect.totals.recognizedTestnetReceipts, "0");
  assert.equal(incorrect.orderContribution.beforeOperatingCostsTinybars, null);
});
