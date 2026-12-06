import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { encodeHcsMessage, prepareHcsPublication } from "../server/hcs/export";
import { maxHcsMessageBytes, parseHcsMessage, type HcsOrderMessage } from "../server/hcs/schema";

const seller = "0.0.1234";
const buyer = "0.0.4321-1796400000-000000001";
const supplier = "0.0.4321-1796400000-000000002";
const refund = seller + "-1796400000-000000003";
const from = new Date(1796400000_000).toISOString();
const to = new Date(1796400300_000).toISOString();
const deliveredAt = new Date(1796400200_000).toISOString();
const orderId = "00000000-0000-4000-8000-000000000123";
const sensitive = "builder-private-receipt-buyer-prompt-and-proof";

function fixture(refunded = false) {
  const entries = [{
    role: "buyer", transactionId: buyer, consensusTimestamp: "1796400100.000000001", status: "SUCCESS",
    principalTinybars: "2000000", networkFeeTinybars: "200", feePayer: "external", note: sensitive,
  }, refunded ? {
    role: "refund", transactionId: refund, consensusTimestamp: "1796400100.000000002", status: "SUCCESS",
    principalTinybars: "2000000", networkFeeTinybars: "200", feePayer: "seller", note: sensitive,
  } : {
    role: "supplier", transactionId: supplier, consensusTimestamp: "1796400100.000000002", status: "SUCCESS",
    principalTinybars: "1000000", networkFeeTinybars: "300", feePayer: "external", note: sensitive,
  }];
  return {
    network: "hedera:testnet", observedUnit: "tinybars", seller, period: { from, toExclusive: to },
    reconciliation: { completeForRecordedReferences: true, unresolved: [] as unknown[] },
    orderContribution: { reconciledHbarOrders: 1, otherReportedOrders: 0, beforeOperatingCostsTinybars: refunded ? "-200" : "1000000" },
    totals: {
      buyerPayments: "2000000", recognizedTestnetReceipts: refunded ? "0" : "2000000",
      refundPrincipal: refunded ? "2000000" : "0", supplierDebits: refunded ? "0" : "1000000",
      sellerNetworkFees: refunded ? "200" : "0", externallyPaidNetworkFees: refunded ? "200" : "500",
      realRevenue: "0", supplierTestUsdcAtomic: "0", unmatchedEvmDeposits: "0", unmatchedEvmRefundPrincipal: "0",
    },
    orders: [{
      orderId: orderId, statusAsOfExport: refunded ? "refunded" : "delivered", counterparty: "independent-attested",
      deliveredAt: refunded ? null : deliveredAt,
      recognizedTestnetReceiptsTinybars: refunded ? "0" : "2000000",
      economics: {
        status: "reconciled", earnedTinybars: refunded ? "0" : "2000000", supplierSpendTinybars: refunded ? "0" : "1000000",
        refundPrincipalTinybars: refunded ? "2000000" : "0", sellerFeesTinybars: refunded ? "200" : "0",
        contributionBeforeOperatingCostsTinybars: refunded ? "-200" : "1000000",
      },
      privateReceipt: sensitive, entries,
    }],
    unmatchedEvmTransfers: [] as unknown[],
    ordersReadAt: deliveredAt,
    offChainEstimates: { evidence: sensitive },
    apiKey: sensitive,
  };
}

test("redacts private data, emits evidence then summary, and hashes the exact canonical export bytes", () => {
  const report = fixture();
  const publication = prepareHcsPublication(report);
  assert.equal(publication.reportSha256, createHash("sha256").update(publication.bytes).digest("hex"));
  assert.notEqual(createHash("sha256").update(Buffer.concat([publication.bytes, Buffer.from("\n")])).digest("hex"),
    publication.reportSha256, "Formatting changes the file hash.");
  report.orders[0].entries.reverse();
  const reordered = prepareHcsPublication({ ...report, ordersReadAt: to, offChainEstimates: { evidence: "different" } });
  assert.deepEqual(reordered, publication);
  assert.doesNotMatch(publication.bytes.toString(), /builder-private|apiKey|privateReceipt|offChainEstimates/);
  assert.deepEqual(publication.messages.map(message => message.key), ["order:" + orderId, "summary"]);
  const evidence = parseHcsMessage(JSON.parse(publication.messages[0].bytes.toString()));
  const summary = parseHcsMessage(JSON.parse(publication.messages[1].bytes.toString()));
  assert.equal(evidence?.type, "taskroute.order");
  assert.equal(summary?.type, "taskroute.ledger");
  assert.equal(summary?.exportSha256, publication.reportSha256);
  assert.equal(evidence?.exportSha256, publication.reportSha256);
  assert.ok(publication.messages.every(message => message.bytes.byteLength <= maxHcsMessageBytes));
});

test("includes a negative refunded contribution without treating returned principal as revenue", () => {
  const publication = prepareHcsPublication(fixture(true));
  const summary = JSON.parse(publication.messages[1].bytes.toString());
  assert.equal(summary.buyerPaymentsTinybars, "2000000");
  assert.equal(summary.refundsTinybars, "2000000");
  assert.equal(summary.contributionBeforeOperatingCostsTinybars, "-200");
  assert.equal(JSON.parse(publication.bytes.toString()).totals.earnedReceiptsTinybars, "0");
});

test("rejects unresolved, duplicated, mixed, filtered and inconsistent report evidence", () => {
  const unr = fixture();
  unr.reconciliation.unresolved.push({ reason: sensitive });
  assert.throws(() => prepareHcsPublication(unr), /fully reconciled/);
  assert.throws(() => prepareHcsPublication({ ...fixture(), selectedOrder: orderId }), /fully reconciled/);
  const pending = fixture();
  pending.orders[0].statusAsOfExport = "fulfilling";
  assert.throws(() => prepareHcsPublication(pending), /closed, fully reconciled/);
  const mixed = fixture();
  mixed.orders[0].economics.status = "mixed-assets";
  assert.throws(() => prepareHcsPublication(mixed), /closed, fully reconciled/);
  const dup = fixture();
  dup.orders[0].entries.push({ ...dup.orders[0].entries[1], principalTinybars: "0", networkFeeTinybars: "0" });
  assert.throws(() => prepareHcsPublication(dup), /Transaction evidence occurs more than once/);
  const incorrect = fixture();
  incorrect.totals.buyerPayments = "1000";
  assert.throws(() => prepareHcsPublication(incorrect), /Period totals/);
});

test("schema rejects extra metadata, invalid dates, and oversized encoded messages", () => {
  const publication = prepareHcsPublication(fixture());
  const evidence = parseHcsMessage(JSON.parse(publication.messages[0].bytes.toString())) as HcsOrderMessage;
  assert.equal(parseHcsMessage({ ...evidence, rawPrompt: sensitive }), null);
  assert.equal(parseHcsMessage({ ...evidence, period: { from: "2026-02-30T00:00:00.000Z", to } }), null);
  assert.equal(parseHcsMessage({ ...evidence, seller: "0.0.0" }), null);
  assert.equal(parseHcsMessage({ ...evidence, supplierTransactions: Array(2) }), null);
  const refs = (offset: number) => Array.from({ length: 10 }, (_, index) =>
    "0.0.999999999999999999-" + String(1796400000 + index + offset) + "-000000002");
  assert.throws(() => encodeHcsMessage({ ...evidence, supplierTransactions: refs(0), refundTransactions: refs(20) }),
    /1024-byte UTF-8 limit/);
});
