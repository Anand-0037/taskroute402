import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { AccountId, Hbar, PrivateKey, Transaction, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { Pool } from "pg";
import { POST as checkout } from "../app/api/checkout/[id]/route";
import { GET as getOrder } from "../app/api/orders/[id]/route";
import { POST as requestQuote } from "../app/api/quote/route";
import { encode, facilitator } from "../server/hedera-payments";
import { claimRefundOrder, findOrder } from "../server/orders";
import { rhizoFeePayer, rhizoPayTo, rhizoRequest } from "../server/rhizo";
import { runSupplierWorkerOnce } from "../server/worker";
import { publishWorkerHeartbeat } from "../server/worker-readiness";
import { supplierPayTo, supplierTransactionKey } from "../server/worker-supplier";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;
const origin = "http://localhost:4365";
const network = "hedera:testnet";
const seller = "0.0.1234";
const buyer = "0.0.9876";
const oracle = "https://oracle7-production.up.railway.app/quote/BTC-USD";
const rhizo = "https://api.rhizo.reza.dev/v1/chat/completions";
const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const snapshotTask = "Get a current BTC/USD market snapshot";
const writingTask = "Write a short welcome note";
const welcome = "Welcome aboard! We are glad you are here.";

function transactionReference(bytes: string) {
  const holder = Transaction.fromBytes(Buffer.from(bytes, "base64"));
  const reference = supplierTransactionKey(holder.transactionId?.toString() ?? "");
  assert.ok(reference, "The fixture needs a valid Hedera transaction reference");
  return reference;
}

function transferRecord(reference: string, from: string, to: string, amount: string, orderId?: string) {
  return {
    name: "CRYPTOTRANSFER", scheduled: false, nonce: 0, result: "SUCCESS", transaction_id: reference,
    memo_base64: orderId ? Buffer.from("taskroute:" + orderId).toString("base64") : null,
    token_transfers: [], nft_transfers: [],
    transfers: [{ account: from, amount: -Number(amount) }, { account: to, amount: Number(amount) }],
  };
}

function supplierChallenge(endpoint: string, payTo: string, amount: string, maxTimeoutSeconds: number) {
  return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": encode({
    x402Version: 2, resource: { url: endpoint, mimeType: "application/json" },
    accepts: [{ scheme: "exact", network, asset: "0.0.0", amount, payTo, maxTimeoutSeconds, extra: { feePayer: rhizoFeePayer } }],
  }) } });
}

test("one composed buyer payment waits for both verified supplier purchases and cannot be replayed", { skip: !connection }, async t => {
  const schema = "composed_paid_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: connection });
  const scopedDatabase = new URL(connection!);
  scopedDatabase.searchParams.set("options", "-c search_path=" + schema);
  await admin.query("CREATE SCHEMA " + schema);
  const build = "d".repeat(40);
  Object.assign(process.env, {
    DATABASE_URL: scopedDatabase.toString(),
    HEDERA_SELLER_ACCOUNT_ID: seller,
    ORDER_ACCESS_SECRET: "composed paid integration fixture only",
    TASKROUTE_BUILD_SHA: build,
    TASKROUTE_ORIGIN: origin,
    TASKROUTE_RHIZO_TESTNET: "true",
    TASKROUTE_JOB_COST_TINYBARS: "0",
  });
  const fixtureWallet = { account: seller, key: PrivateKey.generateED25519() };
  const indexed = new Map<string, object>();
  const purchases: { endpoint: string; reference: string }[] = [];
  const unindexed = new Map<string, object>();
  let buyerSubmissions = 0;
  let rhizoAvailable = true;

  t.mock.method(facilitator, "verify", async () => ({ isValid: true }));
  t.mock.method(facilitator, "settle", async (payment: { payload: { transaction: string } }) => {
    buyerSubmissions++;
    return { success: true, network, transaction: transactionReference(payment.payload.transaction) };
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
      const indexedTransfer = indexed.get(endpoint.slice((mirror + "/transactions/").length));
      return indexedTransfer ? Response.json({ transactions: [indexedTransfer] }) : new Response(null, { status: 404 });
    }

    assert.ok(endpoint === oracle || endpoint === rhizo, "The test must never contact any unmocked service");
    const ai = endpoint === rhizo;
    const amount = ai ? "7000000" : "1000000";
    const payTo = ai ? rhizoPayTo : supplierPayTo;
    const signature = new Headers(init?.headers).get("payment-signature");
    if (!signature) return ai && !rhizoAvailable ? new Response(null, { status: 503 })
      : supplierChallenge(endpoint, payTo, amount, ai ? 300 : 120);

    const { payload } = JSON.parse(Buffer.from(signature, "base64").toString("utf8"));
    const reference = transactionReference(payload.transaction);
    purchases.push({ endpoint, reference });
    if (ai) assert.equal(init?.body, rhizoRequest(writingTask));
    const record = transferRecord(reference, seller, payTo, amount);
    if (!ai) unindexed.set(reference, record);
    else indexed.set(reference, record);

    return Response.json(ai
      ? { model: "nvidia/nemotron-3-super-120b", choices: [{ finish_reason: "stop", message: { role: "assistant", content: welcome } }] }
      : { pair: "BTC-USD", price: 61500, source: "Fixture market feed", observedAt: new Date().toISOString() }, {
      headers: { "payment-response": encode({ success: true, network, transaction: reference }) },
    });
  });

  const quoted = (task: string, maxPrice = "0.3") => requestQuote(new Request(origin + "/api/quote", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ task, maxPrice, deadline: "hour", network }),
  }));
  try {
    await publishWorkerHeartbeat(seller, { rhizoEnabled: true });
    const task = snapshotTask + "; " + writingTask;
    const overBudget = await quoted(task, "0.009");
    const budgetResult = await overBudget.json();
    assert.equal(budgetResult.kind, "budget", JSON.stringify(budgetResult));
    assert.equal(budgetResult.quote, undefined, "A budget must cover both purchases before checkout");

    rhizoAvailable = false;
    const missingSupplier = await quoted(task);
    assert.equal(missingSupplier.status, 503);
    assert.equal((await missingSupplier.json()).quote, undefined, "A missing supplier cannot downgrade the whole job");
    rhizoAvailable = true;

    const reverseResponse = await quoted(writingTask + "; " + snapshotTask);
    const reverse = await reverseResponse.json();
    assert.equal(reverse.kind, "matched", JSON.stringify(reverse));
    assert.ok(reverse.quote?.id, JSON.stringify(reverse));
    const reversedSteps = await admin.query("SELECT provider FROM " + schema +
      ".taskroute_subcontracts WHERE order_id=$1 ORDER BY position", [reverse.quote.id]);
    assert.deepEqual(reversedSteps.rows.map(row => row.provider), ["rhizo", "oracle7"],
      "The buyer's sequence determines work order");
    assert.equal(purchases.length, 0);
    const quoteResponse = await quoted(task);
    assert.equal(quoteResponse.status, 200, await quoteResponse.clone().text());
    const body = await quoteResponse.json();
    assert.equal(body.kind, "matched", JSON.stringify(body));
    assert.equal(body.capabilityId, "composed-work");
    assert.ok(body.quote?.id, JSON.stringify(body));
    const { id, checkoutPath } = body.quote;
    assert.equal(checkoutPath, "/api/checkout/" + id);
    const params = { params: Promise.resolve({ id }) };
    const stored = await findOrder(id);
    assert.ok(stored);
    assert.equal(stored.subcontract_kind, "composed_work");
    const submit = (signature?: string) => checkout(new Request(origin + checkoutPath, {
      method: "POST", headers: { "content-type": "application/json", ...(signature && { "payment-signature": signature }) },
      body: JSON.stringify({ accountId: buyer }),
    }), params);

    process.env.TASKROUTE_BUILD_SHA = "e".repeat(40);
    assert.equal((await submit()).status, 503, "A web build mismatch prevents a composed checkout challenge");
    process.env.TASKROUTE_BUILD_SHA = build;
    const unsigned = await submit();
    assert.equal(unsigned.status, 402, await unsigned.clone().text());
    assert.equal(await runSupplierWorkerOnce(fixtureWallet), false, "An unsigned challenge must never start supplier work");
    assert.equal(purchases.length, 0);
    assert.equal(buyerSubmissions, 0);
    const requested = unsigned.headers.get("payment-required");
    assert.ok(requested);
    const terms = JSON.parse(Buffer.from(requested, "base64").toString("utf8"));
    assert.equal(terms.resource.url, origin + checkoutPath);
    assert.equal(terms.accepts.length, 1);
    assert.equal(terms.accepts[0].network, network);
    assert.equal(terms.accepts[0].payTo, seller);
    assert.equal(terms.accepts[0].amount, stored.amount);

    const transfer = new TransferTransaction().setTransactionId(TransactionId.generate(AccountId.fromString(rhizoFeePayer)))
      .setTransactionValidDuration(120).setNodeAccountIds([AccountId.fromString("0.0.3")])
      .setTransactionMemo("taskroute:" + id)
      .addHbarTransfer(buyer, Hbar.fromTinybars("-" + stored.amount))
      .addHbarTransfer(seller, Hbar.fromTinybars(stored.amount)).freeze();
    await transfer.sign(PrivateKey.generateED25519());
    const bytes = Buffer.from(transfer.toBytes()).toString("base64");
    const buyerReference = transactionReference(bytes);
    const signature = encode({ x402Version: 2, resource: terms.resource, accepted: terms.accepts[0], payload: { transaction: bytes } });

    const pending = await submit(signature);
    assert.equal(pending.status, 202, await pending.clone().text());
    const accepted = await pending.json();
    assert.equal(accepted.status, "settling");
    assert.equal(buyerSubmissions, 1);
    assert.equal(await runSupplierWorkerOnce(fixtureWallet), false, "Missing buyer index evidence must never authorize purchases");

    indexed.set(buyerReference, transferRecord(buyerReference, buyer, seller, stored.amount, id));
    const confirmed = await submit(signature);
    assert.equal(confirmed.status, 200, await confirmed.clone().text());
    const confirmation = await confirmed.json();
    assert.equal(confirmation.status, "paid");
    assert.equal(confirmation.accessToken, accepted.accessToken);
    assert.equal(buyerSubmissions, 1);
    const orderUrl = origin + "/api/orders/" + id;
    const receipt = () => getOrder(new Request(orderUrl, {
      headers: { authorization: "Bearer " + confirmation.accessToken },
    }), params).then(response => response.json());
    assert.equal((await getOrder(new Request(orderUrl), params)).status, 404);

    assert.equal(await runSupplierWorkerOnce(fixtureWallet), true);
    assert.deepEqual(purchases.map(purchase => purchase.endpoint), [oracle]);
    const held = await receipt();
    assert.equal(held.status, "needs_review");
    assert.equal(held.result, undefined);
    assert.deepEqual(held.subcontractSteps.map((step: { status: string }) => step.status), ["pending", "queued"]);
    assert.equal(await claimRefundOrder(seller), null, "The first supplier might already have been paid");
    await runSupplierWorkerOnce(fixtureWallet);
    assert.equal(purchases.length, 1, "Unindexed payment blocks both a replacement and the second purchase");

    const firstReference = purchases[0].reference;
    const firstPayment = unindexed.get(firstReference);
    assert.ok(firstPayment);
    indexed.set(firstReference, firstPayment);
    await admin.query("UPDATE " + schema + ".taskroute_subcontracts SET checked_at=NULL WHERE order_id=$1 AND position=1", [id]);
    await runSupplierWorkerOnce(fixtureWallet);
    const firstStep = await receipt();
    assert.equal(firstStep.status, "paid");
    assert.equal(firstStep.result, undefined);
    assert.deepEqual(firstStep.subcontractSteps.map((step: { status: string }) => step.status), ["confirmed", "queued"]);
    assert.equal(purchases.length, 1);

    await Promise.all([runSupplierWorkerOnce(fixtureWallet), runSupplierWorkerOnce(fixtureWallet)]);
    assert.deepEqual(purchases.map(purchase => purchase.endpoint), [oracle, rhizo]);
    assert.notEqual(purchases[0].reference, purchases[1].reference);

    const delivered = await receipt();
    assert.equal(delivered.status, "delivered");
    assert.equal(delivered.capabilityId, "composed-work");
    assert.equal(delivered.transaction, buyerReference);
    assert.equal(delivered.result.kind, "text");
    assert.match(delivered.result.content, /BTC-USD market snapshot/);
    assert.ok(delivered.result.content.includes(welcome));
    assert.deepEqual(delivered.subcontractSteps.map((step: { transaction: string }) => step.transaction),
      purchases.map(purchase => purchase.reference));
    assert.deepEqual(delivered.subcontractSteps.map((step: { provider: string }) => step.provider), ["oracle7", "rhizo"]);
    assert.ok(delivered.subcontractSteps.every((step: { label?: string; input?: string }) => step.label && step.input === undefined),
      "Public progress shows labels without exposing the committed supplier inputs");
    assert.equal((await findOrder(id))?.supplier_cost, "8000000");
    assert.equal((await submit(signature)).status, 200);
    assert.equal(await runSupplierWorkerOnce(fixtureWallet), false);
    assert.equal(purchases.length, 2);
    assert.equal(buyerSubmissions, 1);
  } finally {
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
