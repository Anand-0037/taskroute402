import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { Pool } from "pg";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readEvidence, summarizeDemoLedger, type LedgerOrder, type LedgerUnmatchedEvmTransfer } from "../server/demo-ledger";
import { supplierPayTo } from "../server/worker-supplier";
import { rhizoPayTo } from "../server/rhizo";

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
    const selected = await exportLedger("--order", selectedOrder);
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
