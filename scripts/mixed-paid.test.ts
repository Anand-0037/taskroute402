import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { AccountId, Hbar, PrivateKey, Transaction, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { Pool } from "pg";
import { POST as checkout } from "../app/api/checkout/[id]/route";
import { GET as getOrder } from "../app/api/orders/[id]/route";
import { POST as requestQuote } from "../app/api/quote/route";
import { encode, facilitator } from "../server/hedera-payments";
import { claimRefundOrder, claimSupplierReconciliationForRefund, findOrder } from "../server/orders";
import { reconcileSupplierReview } from "../server/refunds";
import { rhizoFeePayer, rhizoPayTo, rhizoProbe, rhizoRequest } from "../server/rhizo";
import { runSupplierWorkerOnce } from "../server/worker";
import { publishWorkerHeartbeat } from "../server/worker-readiness";
import { supplierTransactionKey } from "../server/worker-supplier";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;
const origin = "http://localhost:4368";
const network = "hedera:testnet";
const seller = "0.0.1055";
const buyer = "0.0.1027";
const rhizo = "https://api.rhizo.reza.dev/v1/chat/completions";
const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const conversionSource = mirror + "/network/exchangerate";
const writingTask = "write a short welcome note.";
const task = "Show the Hedera network fee conversion; " + writingTask;
const supplierAmount = "7000000";
const note = "Welcome! We are glad you are here.";

function reference(bytes: string) {
  const transaction = Transaction.fromBytes(Buffer.from(bytes, "base64"));
  const id = supplierTransactionKey(transaction.transactionId?.toString() ?? "");
  assert.ok(id, "The fixture needs a canonical transaction reference");
  return id;
}

function transferRecord(id: string, from: string, to: string, amount: string, orderId?: string) {
  return {
    name: "CRYPTOTRANSFER", scheduled: false, nonce: 0, result: "SUCCESS", transaction_id: id,
    memo_base64: orderId ? Buffer.from("taskroute:" + orderId).toString("base64") : null,
    token_transfers: [], nft_transfers: [],
    transfers: [{ account: from, amount: -Number(amount) }, { account: to, amount: Number(amount) }],
  };
}

function supplierChallenge() {
  return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": encode({
    x402Version: 2, resource: { url: rhizo, mimeType: "application/json" },
    accepts: [{ scheme: "exact", network, asset: "0.0.0", amount: supplierAmount,
      payTo: rhizoPayTo, maxTimeoutSeconds: 300, extra: { feePayer: rhizoFeePayer } }],
  }) } });
}

test("a mixed checkout verifies the fee lookup before purchasing one paid result", { skip: !connection }, async t => {
  const schema = "mixed_paid_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: connection });
  const scopedDatabase = new URL(connection!);
  scopedDatabase.searchParams.set("options", "-c search_path=" + schema);
  await admin.query("CREATE SCHEMA " + schema);
  const fixture = {
    DATABASE_URL: scopedDatabase.toString(),
    HEDERA_SELLER_ACCOUNT_ID: seller,
    ORDER_ACCESS_SECRET: "isolated mixed checkout fixture only",
    TASKROUTE_BUILD_SHA: "b".repeat(40),
    TASKROUTE_ORIGIN: origin,
    TASKROUTE_RHIZO_TESTNET: "true",
    TASKROUTE_JOB_COST_TINYBARS: "0",
  };
  const previous = Object.keys(fixture).map(key => ({ key, previousValue: process.env[key] }));
  Object.assign(process.env, fixture);

  const wallet = { account: seller, key: PrivateKey.generateED25519() };
  const buyerKey = PrivateKey.generateED25519();
  const indexed = new Map<string, object>();
  const pendingMirrorRecords = new Map<string, object>();
  const purchases: string[] = [];
  const events: string[] = [];
  let feeSourceAvailable = true;
  let expireRateDuringSupplierQuote = false;
  let rateExpiry: number | undefined;
  let delaySupplierIndexing = false;
  let buyerSubmissions = 0;

  t.mock.method(facilitator, "verify", async () => ({ isValid: true }));
  t.mock.method(facilitator, "settle", async (payment: { payload: { transaction: string } }) => {
    buyerSubmissions++;
    return { success: true, network, transaction: reference(payment.payload.transaction) };
  });
  t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const endpoint = String(target);
    if (endpoint === mirror + "/accounts/" + seller) return Response.json({
      account: seller, deleted: false, balance: { balance: 1_000_000_000 },
    });
    if (endpoint === "https://api.testnet.blocky402.com/supported") return Response.json({
      kinds: [{ x402Version: 2, network, scheme: "exact", extra: { feePayer: rhizoFeePayer } }],
    });
    if (endpoint.startsWith(mirror + "/transactions/")) {
      const record = indexed.get(endpoint.slice((mirror + "/transactions/").length));
      return record ? Response.json({ transactions: [record] }) : new Response(null, { status: 404 });
    }
    if (endpoint === conversionSource) {
      events.push("read fee conversion");
      rateExpiry = Math.floor(Date.now() / 1000) + (expireRateDuringSupplierQuote ? 2 : 600);
      return feeSourceAvailable ? Response.json({
        current_rate: { cent_equivalent: 45, hbar_equivalent: 10, expiration_time: rateExpiry },
      }) : new Response(null, { status: 503 });
    }
    assert.equal(endpoint, rhizo, "A test order must never contact an unmocked service");
    const signature = new Headers(init?.headers).get("payment-signature");
    if (init?.body === rhizoRequest(rhizoProbe)) {
      assert.equal(signature, null, "The public pricing probe must never pay");
      events.push("check public price");
      return supplierChallenge();
    }
    assert.equal(init?.body, rhizoRequest(writingTask), "Only the standalone paid request reaches Rhizo");
    if (!signature) {
      events.push("check exact supplier terms");
      if (expireRateDuringSupplierQuote) {
        assert.ok(rateExpiry && rateExpiry > Date.now() / 1000, "The quote starts with a valid fee conversion");
        await admin.query("SELECT pg_sleep_until(to_timestamp($1::double precision))", [rateExpiry]);
      }
      return supplierChallenge();
    }

    events.push("buy paid output");
    const { payload } = JSON.parse(Buffer.from(signature, "base64").toString("utf8"));
    const id = reference(payload.transaction);
    purchases.push(id);
    const records = delaySupplierIndexing ? pendingMirrorRecords : indexed;
    records.set(id, transferRecord(id, seller, rhizoPayTo, supplierAmount));
    return Response.json({
      model: "nvidia/nemotron-3-super-120b",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: note } }],
    }, { headers: { "payment-response": encode({ success: true, network, transaction: id }) } });
  });

  async function buyOrder() {
    const response = await requestQuote(new Request(origin + "/api/quote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ task, maxPrice: "0.15", deadline: "hour", network }),
    }));
    assert.equal(response.status, 200, await response.clone().text());
    const quote = await response.json();
    assert.equal(quote.kind, "matched", JSON.stringify(quote));
    assert.equal(quote.capabilityId, "mixed-work", JSON.stringify(quote));
    const id = quote.quote?.id;
    assert.equal(typeof id, "string", JSON.stringify(quote));
    const stored = await findOrder(id);
    assert.ok(stored);
    assert.equal(stored.subcontract_kind, "mixed_work");

    const params = { params: Promise.resolve({ id }) };
    const pay = (signature?: string) => checkout(new Request(origin + quote.quote.checkoutPath, {
      method: "POST", headers: { "content-type": "application/json", ...(signature && { "payment-signature": signature }) },
      body: JSON.stringify({ accountId: buyer }),
    }), params);
    const unsigned = await pay();
    assert.equal(unsigned.status, 402, await unsigned.clone().text());
    const encoded = unsigned.headers.get("payment-required");
    assert.ok(encoded);
    const terms = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    assert.equal(terms.accepts.length, 1);
    assert.equal(terms.accepts[0].amount, stored.amount);
    assert.equal(terms.accepts[0].payTo, seller);

    const transaction = new TransferTransaction()
      .setTransactionId(TransactionId.generate(AccountId.fromString(rhizoFeePayer)))
      .setTransactionValidDuration(120).setNodeAccountIds([AccountId.fromString("0.0.3")])
      .setTransactionMemo("taskroute:" + id)
      .addHbarTransfer(buyer, Hbar.fromTinybars("-" + stored.amount))
      .addHbarTransfer(seller, Hbar.fromTinybars(stored.amount)).freeze();
    await transaction.sign(buyerKey);
    const bytes = Buffer.from(transaction.toBytes()).toString("base64");
    const buyerReference = reference(bytes);
    indexed.set(buyerReference, transferRecord(buyerReference, buyer, seller, stored.amount, id));
    const signature = encode({
      x402Version: 2, resource: terms.resource, accepted: terms.accepts[0], payload: { transaction: bytes },
    });
    const paid = await pay(signature);
    assert.equal(paid.status, 200, await paid.clone().text());
    const result = await paid.json();
    assert.equal(result.status, "paid");
    const receipt = () => getOrder(new Request(origin + "/api/orders/" + id, {
      headers: { authorization: "Bearer " + result.accessToken },
    }), params).then(reply => reply.json());
    return { id, receipt, pay: () => pay(signature), buyerReference, amount: stored.amount };
  }

  try {
    await publishWorkerHeartbeat(seller, { rhizoEnabled: true });

    const firstOrder = await buyOrder();
    assert.equal(buyerSubmissions, 1);
    assert.equal(purchases.length, 0);
    const beforeFulfillment = await firstOrder.receipt();
    assert.equal(beforeFulfillment.status, "paid");
    assert.equal(beforeFulfillment.result, undefined, "The buyer must not see a delivered result before fulfillment");
    const start = events.length;
    const claims = await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);
    assert.ok(claims.includes(true));
    assert.deepEqual(events.slice(start), ["read fee conversion", "check exact supplier terms", "buy paid output"]);
    assert.equal(purchases.length, 1);

    const delivered = await firstOrder.receipt();
    assert.equal(delivered.status, "delivered");
    assert.equal(delivered.capabilityId, "mixed-work");
    assert.ok(delivered.result.content.includes(note));
    assert.equal(delivered.result.lookupResults.length, 1);
    assert.equal(delivered.result.lookupResults[0].kind, "exchange-rate");
    assert.equal(delivered.result.lookupResults[0].source, conversionSource);
    assert.equal(delivered.result.lookupResults[0].usdPerHbar, "0.04500000");
    assert.equal(delivered.transaction, firstOrder.buyerReference);
    assert.equal(delivered.supplierTransaction, purchases[0]);
    assert.equal((await findOrder(firstOrder.id))?.supplier_cost, supplierAmount);
    assert.equal((await firstOrder.pay()).status, 200);
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(buyerSubmissions, 1);
    assert.equal(purchases.length, 1);

    delaySupplierIndexing = true;
    const delayed = await buyOrder();
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.equal(purchases.length, 2);
    const delayedReference = purchases[1];
    const unconfirmed = await delayed.receipt();
    assert.equal(unconfirmed.status, "needs_review");
    assert.equal(unconfirmed.result, undefined, "Incomplete settlement cannot expose the saved work");
    await admin.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '25 seconds' WHERE id=$1", [delayed.id]);
    assert.equal(await claimRefundOrder(seller), null, "Do not refund while the supplier debit is ambiguous");
    const indexedDebit = pendingMirrorRecords.get(delayedReference);
    assert.ok(indexedDebit);
    indexed.set(delayedReference, indexedDebit);
    const reconciliation = await claimSupplierReconciliationForRefund(seller);
    assert.equal(reconciliation?.id, delayed.id);
    assert.equal(await reconcileSupplierReview(seller, reconciliation), "confirmed-debit");
    const recovered = await delayed.receipt();
    assert.equal(recovered.status, "delivered");
    assert.equal(recovered.supplierTransaction, delayedReference);
    assert.equal(recovered.result.lookupResults[0].usdPerHbar, "0.04500000");
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(purchases.length, 2, "Reconciliation must never repeat the supplier purchase");

    const sourceFails = await buyOrder();
    const beforeFailure = events.length;
    feeSourceAvailable = false;
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.deepEqual(events.slice(beforeFailure), ["read fee conversion"], "A failed lookup must block even the prompt probe");
    assert.equal(purchases.length, 2);
    const reviewed = await sourceFails.receipt();
    assert.equal(reviewed.status, "needs_review");
    assert.equal(reviewed.result, undefined);
    const stored = await findOrder(sourceFails.id);
    assert.equal(stored?.supplier_tx, null);
    assert.equal(stored?.supplier_cost, "0");
    await admin.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '5 seconds' WHERE id=$1", [sourceFails.id]);
    const refund = await claimRefundOrder(seller);
    assert.equal(refund?.id, sourceFails.id);
    assert.equal(refund.amount, sourceFails.amount);
    assert.equal(refund.refund_tx, null);
    assert.equal(buyerSubmissions, 3);

    feeSourceAvailable = true;
    expireRateDuringSupplierQuote = true;
    const expires = await buyOrder();
    const beforeExpiry = events.length;
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.deepEqual(events.slice(beforeExpiry), ["read fee conversion", "check exact supplier terms"],
      "A conversion that expires during the supplier quote must block submission");
    assert.equal(purchases.length, 2);
    const expired = await expires.receipt();
    assert.equal(expired.status, "needs_review");
    assert.equal(expired.result, undefined, "An expired conversion must not leak into the private receipt");
    const expiredOrder = await findOrder(expires.id);
    assert.equal(expiredOrder?.supplier_tx, null);
    assert.equal(expiredOrder?.mixed_lookup_results, null);
    assert.equal(expiredOrder?.supplier_cost, "0");
    await admin.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '5 seconds' WHERE id=$1", [expires.id]);
    const expiredRefund = await claimRefundOrder(seller);
    assert.equal(expiredRefund?.id, expires.id);
    assert.equal(expiredRefund.amount, expires.amount);
    assert.equal(buyerSubmissions, 4);
  } finally {
    for (const env of previous) {
      if (env.previousValue === undefined) delete process.env[env.key];
      else process.env[env.key] = env.previousValue;
    }
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
