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
