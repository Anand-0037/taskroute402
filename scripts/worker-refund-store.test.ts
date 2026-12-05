import { confirmFixturePayment } from "./order-fixture";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { PrivateKey } from "@x402/hedera";
import { runRefundWorkerOnce } from "../server/refunds";
import {
  beginRefundAttempt,
  buyerOrderView,
  beginSupplierAttempt,
  claimPaidOrder,
  claimPayment,
  claimRefundOrder,
  claimSupplierReconciliationForRefund,
  findOrder,
  finishRefundAttempt,
  flagExhaustedSupplierProbes,
  finishSupplierAttempt,
  holdSupplierAttempt,
  issueQuote,
  listSupplierReviews,
  orderView,
  recordReconciledSupplierDebit,
  recoverStaleFulfillment,
} from "../server/orders";

const database = process.env.TASKROUTE_TEST_DATABASE_URL;

test("refund persistence rejects a duplicate attempt and holds an ambiguous supplier debit", { skip: !database }, async (context) => {
  const admin = new Pool({ connectionString: database });
  const schema = "refund_test_" + randomUUID().replace(/-/g, "");
  const isolatedUrl = new URL(database!);
  isolatedUrl.searchParams.set("options", "-c search_path=" + schema);
  const isolated = new Pool({ connectionString: isolatedUrl.toString() });
  const originalDb = process.env.DATABASE_URL;
  const seller = "0.0.1234";
  const buyer = "0.0.4321";

  async function paidOrder(number: number) {
    const order = await issueQuote({
      task: "HBAR market price", pair: "HBAR-USD", amount: "2000000", supplierBudget: "1000000",
      payTo: seller, feePayer: "0.0.7162784", deadlineAt: new Date(Date.now() + 600000), expiresAt: new Date(Date.now() + 120000),
    });
    const payment = "0.0.7162784-1796400000-" + String(number).padStart(9, "0");
    assert.equal((await claimPayment(order.id, buyer, payment, "test-fingerprint"))?.id, order.id);
    assert.equal((await confirmFixturePayment(order.id, payment))?.status, "paid");
    assert.equal((await claimPaidOrder(seller))?.id, order.id);
    return order.id;
  }

  async function age(id: string) {
    await isolated.query("UPDATE taskroute_orders SET updated_at=now()-interval '3 minutes' WHERE id=$1", [id]);
  }

  try {
    await admin.query("CREATE SCHEMA " + schema);
    process.env.DATABASE_URL = isolatedUrl.toString();

    const id = await paidOrder(1);
    await age(id);
    await recoverStaleFulfillment(seller);
    assert.equal((await findOrder(id))?.status, "needs_review");
    await age(id);

    const claimants = await Promise.all([claimRefundOrder(seller), claimRefundOrder(seller)]);
    assert.equal(claimants.filter(Boolean).length, 1);
    const refund = "0.0.1234-1796400000-000000003";
    const duplicate = "0.0.1234-1796400000-000000004";
    assert.equal(await beginRefundAttempt(id, seller, buyer, "2000000", refund), true);
    assert.equal(await beginRefundAttempt(id, seller, buyer, "2000000", duplicate), false);
    await finishRefundAttempt(id, seller, duplicate, "1");
    assert.equal((await findOrder(id))?.status, "refund_pending");
    await finishRefundAttempt(id, seller, refund, "240000");
    const finished = await findOrder(id);
    assert.equal(finished?.status, "refunded");
    const view = orderView(finished!);
    assert.equal(view.ledger.income, "0");
    assert.equal(view.ledger.cost, "240000");
    assert.equal(view.ledger.refunded, "2000000");
    assert.equal(view.ledger.pendingBuyerPayment, "0");
    const buyerView = buyerOrderView(finished!);
    assert.equal(buyerView.amountRefunded, "2000000");
    assert.equal("ledger" in buyerView, false);
    assert.equal("buyer_account" in buyerView, false);

    const held = await paidOrder(2);
    const supplier = "0.0.7162784-1796400000-000000005";
    assert.equal(await beginSupplierAttempt(held, supplier, "1000000"), true);
    await holdSupplierAttempt(held, "Supplier settlement pending.");
    await age(held);
    assert.equal(await claimRefundOrder(seller), null);
    assert.equal((await claimSupplierReconciliationForRefund(seller))?.supplier_tx, supplier);
    await recordReconciledSupplierDebit(held, seller, supplier);
    await age(held);
    assert.equal((await claimRefundOrder(seller))?.id, held);

    const late = await paidOrder(3);
    const lateSupplier = "0.0.7162784-1796400000-000000006";
    assert.equal(await beginSupplierAttempt(late, lateSupplier, "1000000"), true);
    await isolated.query("UPDATE taskroute_orders SET deadline_at=now()-interval '1 second' WHERE id=$1", [late]);
    await finishSupplierAttempt(late, { kind: "text", content: "Late result" }, lateSupplier);
    const lateView = orderView((await findOrder(late))!);
    assert.equal(lateView.status, "needs_review");
    assert.equal(lateView.result, undefined);
    assert.equal(lateView.supplierTransaction, lateSupplier);
    assert.equal(lateView.ledger.cost, "1000000");
    await age(late);
    assert.equal((await claimRefundOrder(seller))?.id, late);

    const failed = await paidOrder(4);
    const failedSupplier = "0.0.7162784-1796400000-000000007";
    assert.equal(await beginSupplierAttempt(failed, failedSupplier, "1000000"), true);
    await holdSupplierAttempt(failed, "Supplier settlement pending.");
    await age(failed);
    let indexed = false;
    context.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
      assert.equal(String(url), "https://testnet.mirrornode.hedera.com/api/v1/transactions/" + failedSupplier);
      return indexed ? Response.json({ transactions: [{
        transaction_id: failedSupplier, name: "CRYPTOTRANSFER", result: "INSUFFICIENT_ACCOUNT_BALANCE",
        nonce: 0, scheduled: false, transfers: [],
      }] }) : new Response(null, { status: 404 });
    });
    const wallet = { account: seller, key: PrivateKey.generateED25519() };
    assert.equal(await runRefundWorkerOnce(wallet), true);
    await age(failed);
    assert.equal(await claimRefundOrder(seller), null, "Missing mirror data cannot trigger a refund");
    await isolated.query("UPDATE taskroute_orders SET supplier_checked_at=now()-interval '2 minutes' WHERE id=$1", [failed]);
    indexed = true;
    assert.equal(await runRefundWorkerOnce(wallet), true);
    assert.equal((await findOrder(failed))?.supplier_tx, failedSupplier);
    assert.equal((await findOrder(failed))?.supplier_cost, "0");
    await age(failed);
    assert.equal((await claimRefundOrder(seller))?.id, failed);
    assert.equal(await beginRefundAttempt(failed, seller, buyer, "2000000", "0.0.1234-1796400000-000000008"), true);

    const ambiguous = await paidOrder(5);
    const transaction = "0.0.7162784-1796400000-000000009";
    assert.equal(await beginSupplierAttempt(ambiguous, transaction, "1000000"), true);
    assert.equal(await beginSupplierAttempt(ambiguous, "0.0.7162784-1796400000-000000010", "1000000"), false);
    await holdSupplierAttempt(ambiguous, "Supplier settlement pending.");
    await age(ambiguous);
    await isolated.query("UPDATE taskroute_orders SET supplier_probe_count=11 WHERE id=$1", [ambiguous]);
    assert.equal((await claimSupplierReconciliationForRefund(seller))?.supplier_tx, transaction);
    assert.equal(await claimSupplierReconciliationForRefund(seller), null);
    await isolated.query("UPDATE taskroute_orders SET supplier_checked_at=now()-interval '2 minutes' WHERE id=$1", [ambiguous]);
    await flagExhaustedSupplierProbes(seller);
    assert.match((await findOrder(ambiguous))?.failure ?? "", /manual review/i);
    assert.equal(await claimRefundOrder(seller), null);
    assert.deepEqual((await listSupplierReviews(seller, ambiguous)).map(row => row.supplier_tx), [transaction]);
    assert.deepEqual(await listSupplierReviews(buyer, ambiguous), []);
    let attempt = await isolated.query("SELECT status FROM taskroute_supplier_attempts WHERE order_id=$1", [ambiguous]);
    assert.deepEqual(attempt.rows, [{ status: "operator_review" }]);
    await recordReconciledSupplierDebit(ambiguous, seller, transaction);
    attempt = await isolated.query("SELECT status FROM taskroute_supplier_attempts WHERE order_id=$1", [ambiguous]);
    assert.deepEqual(attempt.rows, [{ status: "confirmed" }]);
    assert.deepEqual(await listSupplierReviews(seller, ambiguous), []);

  } finally {
    if (originalDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDb;
    await isolated.end();
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  }
});
