import assert from "node:assert/strict";
import test from "node:test";
import { receiptProgress } from "../lib/receipt-progress";

const buyer = { transaction: "0.0.1@10.1", amountPaid: "1500000" };
const supplier = { supplierTransaction: "0.0.2@11.1", supplierDebit: { amountAtomic: "1000000" } };
const first = { position: 1, status: "confirmed", transaction: "0.0.2@11.1", amount: "1000000" };
const second = { ...first, position: 2, transaction: "0.0.2@12.1" };

test("receipt milestones need a confirmed amount and reference, and a delivered result", () => {
  assert.deepEqual(receiptProgress({ status: "needs_review", transaction: buyer.transaction,
    supplierTransaction: supplier.supplierTransaction }).map(step => step.complete), [false, false, false]);
  assert.deepEqual(receiptProgress({ status: "delivered", ...buyer, ...supplier,
    result: { content: "BTC/USD output" } }).map(step => step.complete), [true, true, true]);
  const refunded = receiptProgress({ status: "refunded", ...buyer, ...supplier });
  assert.deepEqual(refunded.map(step => step.complete), [true, true, false]);
  assert.equal(refunded[2].detail, "Order refunded");
});

test("a brief needs evidence for both distinct subcontract payments", () => {
  const progress = (subcontractSteps: typeof first[]) =>
    receiptProgress({ status: "fulfilling", capabilityId: "market-brief", ...buyer, ...supplier, subcontractSteps })[1];
  assert.equal(progress([]).complete, false);
  assert.equal(progress([first]).detail, "One of two payments confirmed");
  assert.equal(progress([first, { ...second, transaction: first.transaction }]).complete, false);
  assert.equal(progress([first, { ...second, status: "pending" }]).complete, false);
  assert.equal(progress([first, { ...second, amount: "0" }]).complete, false);
  assert.equal(progress([first, second]).complete, true);
});

test("composed receipt counts the two paid steps and keeps them distinct from the buyer payment", () => {
  const progress = (subcontractSteps: typeof first[]) =>
    receiptProgress({ status: "fulfilling", capabilityId: "composed-work", ...buyer, subcontractSteps })[1];
  assert.equal(progress([first, { ...second, transaction: buyer.transaction }]).complete, false);
  assert.equal(progress([first, second]).detail, "Both supplier payments confirmed");
});

test("mixed receipt requires every lookup and one separate confirmed supplier payment", () => {
  const fee = { kind: "exchange-rate", network: "hedera:testnet", usdPerHbar: "0.12345678",
    expiresAt: "2026-12-06T22:00:00.000Z", source: "https://testnet.mirrornode.hedera.com/api/v1/network/exchangerate" } as const;
  const mixed = { capabilityId: "mixed-work", expectedLookupCount: 1, status: "delivered", ...buyer, ...supplier,
    result: { content: "BTC/USD output", lookupResults: [fee] } };
  assert.deepEqual(receiptProgress(mixed).map(step => step.complete), [true, true, true]);
  const incomplete = [
    { ...mixed, result: { ...mixed.result, lookupResults: [] } },
    { ...mixed, expectedLookupCount: 2 },
    { ...mixed, supplierTransaction: "0.0.1-10-000000001" },
    { ...mixed, supplierTransaction: "invalid" },
  ];
  for (const receipt of incomplete) {
    assert.equal(receiptProgress(receipt)[2].detail, "Delivery evidence is incomplete");
  }
});
