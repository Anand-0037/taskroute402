import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { AccountId, Hbar, PrivateKey, Transaction, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { POST as checkout } from "../app/api/checkout/[id]/route";
import { assertPayment, facilitator, encode, paymentRequirement } from "../server/hedera-payments";
import { publishWorkerHeartbeat } from "../server/worker-readiness";
import { supplierTransactionKey } from "../server/worker-supplier";
import { Pool } from "pg";
import { beginNativeSubmission, claimBuyerReconciliation, claimPaidOrder, claimPayment, findOrder, issueQuote, reconcileNativePayment, reserveCheckout } from "../server/orders";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;

test("native fulfillment waits for a uniquely indexed transfer with the exact order memo", { skip: !connection }, async context => {
  const admin = new Pool({ connectionString: connection });
  const schema = "native_proof_" + randomUUID().replaceAll("-", "");
  const url = new URL(connection!);
  url.searchParams.set("options", "-c search_path=" + schema);
  await admin.query("CREATE SCHEMA " + schema);
  process.env.DATABASE_URL = url.toString();
  const seller = "0.0.1234";
  const buyer = "0.0.4321";
  const feePayer = "0.0.7162784";
  const reference = feePayer + "-1796400000-000000123";
  const terms = { task: "Current BTC/USD snapshot", pair: "BTC-USD", amount: "2000000", supplierBudget: "1000000",
    payTo: seller, feePayer, deadlineAt: new Date(Date.now() + 600_000), expiresAt: new Date(Date.now() + 90_000) };
  try {
    const first = await issueQuote(terms);
    const second = await issueQuote(terms);
    const pending = (await claimPayment(first.id, buyer, reference, "fixture-signature"))!;
    assert.equal(await claimPayment(second.id, buyer, reference, "fixture-signature"), null);
    let records: object[] | null = null;
    context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
      assert.equal(String(target), "https://testnet.mirrornode.hedera.com/api/v1/transactions/" + reference);
      return records ? Response.json({ transactions: records }) : new Response(null, { status: 404 });
    });
    assert.equal((await reconcileNativePayment(pending)).status, "settling");
    assert.equal(await claimPaidOrder(seller), null);
    const indexed = {
      transaction_id: reference, result: "SUCCESS", name: "CRYPTOTRANSFER", scheduled: false, nonce: 0,
      memo_base64: Buffer.from("taskroute:" + first.id).toString("base64"),
      token_transfers: [], nft_transfers: [],
      transfers: [{ account: buyer, amount: -2000000 }, { account: seller, amount: 2000000 }],
    };
    records = [{ ...indexed, memo_base64: Buffer.from("taskroute:" + second.id).toString("base64") }];
    assert.equal((await reconcileNativePayment(pending)).status, "settling");
    records = [indexed, indexed];
    assert.equal((await reconcileNativePayment(pending)).status, "settling");
    records = [{ ...indexed, token_transfers: [{ token_id: "0.0.1" }] }];
    assert.equal((await reconcileNativePayment(pending)).status, "settling");
    records = [{ ...indexed, result: "DUPLICATE_TRANSACTION" }, indexed];
    assert.equal((await reconcileNativePayment(pending)).status, "paid");
    assert.equal((await claimPaidOrder(seller))?.id, first.id);
    assert.equal(await claimPaidOrder(seller), null);

    process.env.ORDER_ACCESS_SECRET = "fixture native payment order access secret";
    process.env.HEDERA_SELLER_ACCOUNT_ID = seller;
    await publishWorkerHeartbeat(seller);
    const quoted = await issueQuote(terms);
    const route = "/api/checkout/" + quoted.id;
    const origin = "http://localhost:4365";
    process.env.TASKROUTE_ORIGIN = origin;
    const transfer = new TransferTransaction()
      .setTransactionId(TransactionId.generate(AccountId.fromString(feePayer)))
      .setNodeAccountIds([AccountId.fromString("0.0.3")])
      .setTransactionMemo("taskroute:" + quoted.id)
      .addHbarTransfer(buyer, Hbar.fromTinybars("-2000000"))
      .addHbarTransfer(seller, Hbar.fromTinybars("2000000"))
      .freeze();
    await transfer.sign(PrivateKey.generateED25519());
    const signedRef = supplierTransactionKey(transfer.transactionId!.toString())!;
    const header = encode({ x402Version: 2, resource: { url: origin + route }, accepted: paymentRequirement(quoted),
      payload: { transaction: Buffer.from(transfer.toBytes()).toString("base64") } });
    context.mock.restoreAll();
    let mirrorIndexed = false;
    context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
      if (String(target).endsWith("/accounts/" + seller)) {
        return Response.json({ account: seller, deleted: false, balance: { balance: 1_000_000_000 } });
      }
      assert.ok(String(target).endsWith("/transactions/" + signedRef));
      return mirrorIndexed ? Response.json({ transactions: [{ ...indexed, transaction_id: signedRef,
        memo_base64: Buffer.from("taskroute:" + quoted.id).toString("base64") }] }) : new Response(null, { status: 404 });
    });
    context.mock.method(facilitator, "verify", async () => ({ isValid: true }));
    const settle = context.mock.method(facilitator, "settle", async () => ({
      success: true, network: "hedera:testnet", transaction: signedRef,
    }));
    const request = () => new Request(origin + route, { method: "POST", headers: { "payment-signature": header },
      body: JSON.stringify({ accountId: buyer }) });
    const params = { params: Promise.resolve({ id: quoted.id }) };
    const accepted = await checkout(request(), params);
    assert.equal(accepted.status, 202, await accepted.clone().text());
    assert.equal(accepted.headers.has("payment-response"), false);
    assert.equal((await accepted.json()).status, "settling");
    assert.equal(await claimPaidOrder(seller), null);
    mirrorIndexed = true;
    const recovered = await checkout(request(), params);
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).status, "paid");
    assert.equal(settle.mock.callCount(), 1);
    context.mock.restoreAll();
    const scopePayment = async () => {
      const order = await issueQuote(terms);
      const path = "/api/checkout/" + order.id;
      const resource = origin + path;
      const paymentTerms = paymentRequirement(order);
      const tx = new TransferTransaction()
        .setTransactionId(TransactionId.generate(AccountId.fromString(feePayer)))
        .setTransactionValidDuration(120)
        .setNodeAccountIds([AccountId.fromString("0.0.3")])
        .setTransactionMemo("taskroute:" + order.id)
        .addHbarTransfer(buyer, Hbar.fromTinybars("-2000000"))
        .addHbarTransfer(seller, Hbar.fromTinybars("2000000")).freeze();
      await tx.sign(PrivateKey.generateED25519());
      const payload = encode({ x402Version: 2, resource: { url: resource }, accepted: paymentTerms,
        payload: { transaction: Buffer.from(tx.toBytes()).toString("base64") } });
      const signed = assertPayment(payload, paymentTerms, buyer, resource, order.id);
      const submit = () => checkout(new Request(resource, { method: "POST", headers: { "payment-signature": payload },
        body: JSON.stringify({ accountId: buyer }) }), { params: Promise.resolve({ id: order.id }) });
      return { order, signed, submit };
    };
    const recoveredTransactions: string[] = [];
    context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
      if (String(target).endsWith("/accounts/" + seller)) {
        return Response.json({ account: seller, deleted: false, balance: { balance: 1_000_000_000 } });
      }
      assert.match(String(target), /\/transactions\//);
      return new Response(null, { status: 404 });
    });
    context.mock.method(facilitator, "verify", async () => ({ isValid: false }));
    context.mock.method(facilitator, "settle", async (payment: Parameters<typeof facilitator.settle>[0]) => {
      const bytes = Buffer.from(String(payment.payload.transaction), "base64");
      const ref = supplierTransactionKey(Transaction.fromBytes(bytes).transactionId!.toString())!;
      recoveredTransactions.push(ref);
      return { success: true, network: "hedera:testnet", transaction: ref };
    });
    const rejected = await scopePayment();
    for (let replay = 0; replay < 2; replay++) {
      const invalid = await rejected.submit();
      assert.equal(invalid.status, 422);
      assert.equal((await invalid.json()).paymentState, "not-submitted");
    }
    assert.equal(recoveredTransactions.length, 0);
    assert.equal((await findOrder(rejected.order.id))?.payment_tx, null);

    const prepared = await scopePayment();
    assert.equal(await reserveCheckout(prepared.order, "native"), true);
    const savedClaim = await claimPayment(prepared.order.id, buyer, prepared.signed.transaction,
      prepared.signed.fingerprint, prepared.signed.validUntil);
    assert.equal(savedClaim?.native_payment_submissions, 0);
    // The first request crashed after the claim, so the exact signed bytes recover it.
    const retries = await Promise.all([prepared.submit(), prepared.submit()]);
    assert.ok(retries.some(reply => reply.status === 202));
    assert.ok(retries.every(reply => reply.status === 202 || reply.status === 503));
    assert.deepEqual(recoveredTransactions, [prepared.signed.transaction]);
    assert.equal((await findOrder(prepared.order.id))?.native_payment_submissions, 1);

    const interrupted = await scopePayment();
    assert.equal(await reserveCheckout(interrupted.order, "native"), true);
    const interruptedClaim = await claimPayment(interrupted.order.id, buyer, interrupted.signed.transaction,
      interrupted.signed.fingerprint, interrupted.signed.validUntil);
    assert.ok(interruptedClaim);
    await beginNativeSubmission(interruptedClaim);
    const hold = await interrupted.submit();
    assert.equal(hold.status, 503);
    assert.equal((await hold.json()).paymentState, undefined);
    await admin.query("UPDATE " + schema + ".taskroute_orders SET native_payment_last_submitted_at=now()-interval '16 seconds' WHERE id=$1",
      [interrupted.order.id]);
    const resumed = await interrupted.submit();
    assert.equal(resumed.status, 202);
    assert.equal((await interrupted.submit()).status, 202);
    assert.deepEqual(recoveredTransactions, [prepared.signed.transaction, interrupted.signed.transaction]);
    assert.equal((await findOrder(interrupted.order.id))?.native_payment_submissions, 2);

    const offline = await scopePayment();
    assert.equal(await reserveCheckout(offline.order, "native"), true);
    assert.ok(await claimPayment(offline.order.id, buyer, offline.signed.transaction,
      offline.signed.fingerprint, offline.signed.validUntil));
    await admin.query("UPDATE " + schema + ".taskroute_orders SET native_payment_valid_until=now()-interval '1 second', " +
      "updated_at=now()-interval '2 hours',buyer_payment_resolution='operator_review' WHERE id=$1", [offline.order.id]);
    const expiry = await claimBuyerReconciliation(seller);
    assert.equal(expiry?.id, offline.order.id);
    assert.ok(expiry);
    const closed = await reconcileNativePayment(expiry);
    assert.equal(closed.buyer_payment_resolution, "failed");
    assert.equal(closed.native_payment_submissions, 0);
    assert.equal(closed.settlement_verified, false);
    assert.equal(recoveredTransactions.length, 2);


  } finally {
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
