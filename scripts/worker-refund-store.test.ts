import { confirmFixturePayment } from "./order-fixture";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { PrivateKey, TransferTransaction } from "@x402/hedera";
import { replaceFailedRefund, runRefundWorkerOnce } from "../server/refunds";
import { storeFailedRefund } from "../server/refund-failures";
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
  saveSupplierResult,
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
    await saveSupplierResult(late, lateSupplier, { kind: "text", content: "Late result" });
    await recordReconciledSupplierDebit(late, seller, lateSupplier);
    const lateView = orderView((await findOrder(late))!);
    assert.equal(lateView.status, "needs_review");
    assert.equal(lateView.result, undefined);
    assert.equal((await findOrder(late))?.delivered_at, null);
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

    const restored = await paidOrder(6);
    const restoredSupplier = "0.0.7162784-1796400000-000000011";
    assert.equal(await beginSupplierAttempt(restored, restoredSupplier, "1000000"), true);
    await saveSupplierResult(restored, restoredSupplier, { kind: "text", content: "Validated before restart" });
    await age(restored);
    await recoverStaleFulfillment(seller);
    assert.notEqual((await claimRefundOrder(seller))?.id, restored, "No refund may race an unconfirmed supplier debit");
    assert.equal(buyerOrderView((await findOrder(restored))!).result, undefined);
    await recordReconciledSupplierDebit(restored, seller, restoredSupplier);
    await recordReconciledSupplierDebit(restored, seller, restoredSupplier);
    const delivered = (await findOrder(restored))!;
    assert.equal(delivered.status, "delivered");
    assert.ok(delivered.delivered_at instanceof Date);
    assert.equal(buyerOrderView(delivered).result?.content, "Validated before restart");
    assert.equal(delivered.supplier_cost, "1000000");
    assert.notEqual((await claimRefundOrder(seller))?.id, restored);

    const failedRefund = await paidOrder(7);
    await holdSupplierAttempt(failedRefund, "No supplier charge.");
    await isolated.query("UPDATE taskroute_orders SET status='refund_pending' WHERE id=$1", [failedRefund]);
    const original = seller + "-1796400000-000000012";
    const substitute = seller + "-1796400000-000000013";
    const competing = seller + "-1796400000-000000014";
    assert.equal(await beginRefundAttempt(failedRefund, seller, buyer, "2000000", original), true);
    const evidence = { fee: "240000", consensusTimestamp: "1796400001.000000000", failureCode: "INSUFFICIENT_PAYER_BALANCE" };
    const missingMirror = context.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
    await assert.rejects(() => replaceFailedRefund(failedRefund, wallet), /requires an exact indexed failure/);
    missingMirror.mock.restore();
    assert.equal((await findOrder(failedRefund))?.refund_tx, original);
    assert.equal(await storeFailedRefund(failedRefund, buyer, original, evidence, competing), null);
    assert.ok(await storeFailedRefund(failedRefund, seller, original, evidence));
    assert.ok(await storeFailedRefund(failedRefund, seller, original, evidence));
    assert.equal((await findOrder(failedRefund))?.refund_failure_fees, "240000");

    const simultaneous = await Promise.all([
      storeFailedRefund(failedRefund, seller, original, evidence, substitute),
      storeFailedRefund(failedRefund, seller, original, evidence, competing),
    ]);
    assert.deepEqual(simultaneous.filter(Boolean), [{ availableFee: 4_760_000n }]);
    const winner = simultaneous[0] ? substitute : competing;
    assert.equal((await findOrder(failedRefund))?.refund_tx, winner);
    assert.equal(await storeFailedRefund(failedRefund, seller, winner,
      { ...evidence, consensusTimestamp: "1796400002.000000000" }, seller + "-1796400000-000000015"), null);
    await finishRefundAttempt(failedRefund, seller, original, "100000");
    assert.equal((await findOrder(failedRefund))?.status, "refund_pending");
    await finishRefundAttempt(failedRefund, seller, winner, "400000");
    const refundedAfterReplacement = (await findOrder(failedRefund))!;
    assert.equal(refundedAfterReplacement.status, "refunded");
    assert.equal(orderView(refundedAfterReplacement).ledger.refundFee, "640000");
    const archive = await isolated.query("SELECT transaction_id,fee,consensus_at,replacement_tx FROM taskroute_failed_refunds WHERE order_id=$1",
      [failedRefund]);
    assert.deepEqual(archive.rows, [{ transaction_id: original, fee: "240000", consensus_at: evidence.consensusTimestamp,
      replacement_tx: winner }]);

    const interruptedRefund = await paidOrder(8);
    await holdSupplierAttempt(interruptedRefund, "No supplier charge.");
    await isolated.query("UPDATE taskroute_orders SET status='refund_pending' WHERE id=$1", [interruptedRefund]);
    const beforeInterruption = seller + "-1796400000-000000016";
    assert.equal(await beginRefundAttempt(interruptedRefund, seller, buyer, "2000000", beforeInterruption), true);
    const simulatedMirror = context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      if (!String(input).endsWith(beforeInterruption)) return new Response(null, { status: 404 });
      return Response.json({ transactions: [{ transaction_id: beforeInterruption, name: "CRYPTOTRANSFER",
        result: evidence.failureCode, nonce: 0, scheduled: false, consensus_timestamp: evidence.consensusTimestamp,
        charged_tx_fee: Number(evidence.fee), token_transfers: [], nft_transfers: [],
        transfers: [{ account: seller, amount: -Number(evidence.fee) }, { account: "0.0.1", amount: Number(evidence.fee) }],
      }] });
    });
    const sign = context.mock.method(TransferTransaction.prototype, "sign", async function(this: TransferTransaction) {
      return this;
    });
    const broadcast = context.mock.method(TransferTransaction.prototype, "execute", async () => {
      throw Error("No gRPC call in this fixture");
    });
    const requests = await Promise.allSettled([
      replaceFailedRefund(interruptedRefund, wallet),
      replaceFailedRefund(interruptedRefund, wallet),
    ]);
    assert.equal(requests.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(sign.mock.callCount(), 1);
    assert.equal(broadcast.mock.callCount(), 1);
    assert.notEqual((await findOrder(interruptedRefund))?.refund_tx, beforeInterruption);
    await assert.rejects(() => replaceFailedRefund(interruptedRefund, wallet), /requires an exact indexed failure/);
    assert.equal(sign.mock.callCount(), 1, "An unseen replacement cannot authorize a second signature");
    assert.equal(broadcast.mock.callCount(), 1);
    simulatedMirror.mock.restore();

  } finally {
    if (originalDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDb;
    await isolated.end();
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  }
});
