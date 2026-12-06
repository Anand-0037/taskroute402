import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { AccountId, Hbar, PrivateKey, Transaction, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { Pool } from "pg";
import { POST as checkout } from "../app/api/checkout/[id]/route";
import { GET as getOrder } from "../app/api/orders/[id]/route";
import { POST as requestQuote } from "../app/api/quote/route";
import { buildDependentTextPrompt, dependentTextCommitment } from "../server/composed-dependency";
import { encode, facilitator } from "../server/hedera-payments";
import { claimRefundOrder, findOrder } from "../server/orders";
import { rhizoFeePayer, rhizoPayTo, rhizoProbe, rhizoRequest } from "../server/rhizo";
import { runSupplierWorkerOnce } from "../server/worker";
import { publishWorkerHeartbeat } from "../server/worker-readiness";
import { supplierTransactionKey } from "../server/worker-supplier";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;
const origin = "http://localhost:4367";
const network = "hedera:testnet";
const seller = "0.0.1054";
const buyer = "0.0.1026";
const rhizo = "https://api.rhizo.reza.dev/v1/chat/completions";
const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const writingTask = "Write a short welcome note";
const task = writingTask + "; translate the result into Spanish";
const template = JSON.stringify({ kind: "translate", language: "Spanish" });
const note = "Welcome, Team \"South\"!\nYou are in the right place.";
const translation = "¡Bienvenido, equipo «Sur»!\nEstás en el lugar correcto.";
const supplierAmount = "7000000";

function reference(bytes: string) {
  const transaction = Transaction.fromBytes(Buffer.from(bytes, "base64"));
  const id = supplierTransactionKey(transaction.transactionId?.toString() ?? "");
  assert.ok(id, "The fixture needs a canonical transaction reference");
  return id;
}

function signedReference(signature: string) {
  const { payload } = JSON.parse(Buffer.from(signature, "base64").toString("utf8"));
  return reference(payload.transaction);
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

test("a dependent translation only pays for verified first-step output", { skip: !connection }, async t => {
  const derivedPrompt = buildDependentTextPrompt(template, note);
  assert.ok(derivedPrompt.includes(JSON.stringify(note)), "The first output stays framed as source data");
  assert.ok(derivedPrompt.includes("Spanish"));
  assert.ok(!derivedPrompt.includes(writingTask), "The dependency uses the output instead of the original prompt");
  const schema = "composed_dependent_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: connection });
  const scopedDatabase = new URL(connection!);
  scopedDatabase.searchParams.set("options", "-c search_path=" + schema);
  await admin.query("CREATE SCHEMA " + schema);
  const fixture = {
    DATABASE_URL: scopedDatabase.toString(),
    HEDERA_SELLER_ACCOUNT_ID: seller,
    ORDER_ACCESS_SECRET: "isolated dependent order test fixture",
    TASKROUTE_BUILD_SHA: "a".repeat(40),
    TASKROUTE_ORIGIN: origin,
    TASKROUTE_RHIZO_TESTNET: "true",
    TASKROUTE_JOB_COST_TINYBARS: "0",
  };
  const previous = Object.keys(fixture).map(key => ({ key, previousValue: process.env[key] }));
  Object.assign(process.env, fixture);

  const wallet = { account: seller, key: PrivateKey.generateED25519() };
  const buyerKey = PrivateKey.generateED25519();
  const indexed = new Map<string, object>();
  const delayed = new Map<string, object>();
  const outgoing: { stage: "first" | "dependent" | "probe"; request: string; signed: boolean }[] = [];
  const purchases: { stage: "first" | "dependent"; id: string }[] = [];
  let delayFirst = true;
  let invalidFirstOutput = false;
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
    assert.equal(endpoint, rhizo, "A test order must never contact any unmocked service");
    assert.equal(typeof init?.body, "string");
    const request = init?.body as string;
    const stage = request === rhizoRequest(writingTask) ? "first"
      : request === rhizoRequest(derivedPrompt) ? "dependent" : "probe";
    if (stage === "probe") assert.equal(request, rhizoRequest(rhizoProbe), "The paid route must not use a different prompt");
    const signature = new Headers(init?.headers).get("payment-signature");
    outgoing.push({ stage, request, signed: Boolean(signature) });
    if (!signature) return supplierChallenge();
    if (stage === "probe") throw Error("A public pricing probe must never pay");

    const id = signedReference(signature);
    purchases.push({ stage, id });
    const record = transferRecord(id, seller, rhizoPayTo, supplierAmount);
    if (stage === "first" && delayFirst) delayed.set(id, record);
    else indexed.set(id, record);

    const content = stage === "first" ? note : translation;
    const finishReason = stage === "first" && invalidFirstOutput ? "length" : "stop";
    return Response.json({
      model: "nvidia/nemotron-3-super-120b",
      choices: [{ finish_reason: finishReason, message: { role: "assistant", content } }],
    }, { headers: { "payment-response": encode({ success: true, network, transaction: id }) } });
  });

  async function buyOrder() {
    const response = await requestQuote(new Request(origin + "/api/quote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ task, maxPrice: "0.35", deadline: "hour", network }),
    }));
    assert.equal(response.status, 200, await response.clone().text());
    const quote = await response.json();
    assert.equal(quote.kind, "matched", JSON.stringify(quote));
    assert.equal(quote.capabilityId, "composed-work", JSON.stringify(quote));
    const id = quote.quote?.id;
    assert.equal(typeof id, "string", JSON.stringify(quote));
    const stored = await findOrder(id);
    assert.ok(stored);
    assert.equal(stored.subcontract_kind, "composed_work");
    const steps = await admin.query("SELECT position, input, input_source, request_hash FROM " + schema +
      ".taskroute_subcontracts WHERE order_id=$1 ORDER BY position", [id]);
    assert.deepEqual(steps.rows.map(step => [step.position, step.input_source]), [[1, null], [2, "prior_text"]]);
    assert.equal(steps.rows[1].input, template);
    assert.equal(steps.rows[1].request_hash, dependentTextCommitment(template));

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
    const orderUrl = origin + "/api/orders/" + id;
    const receipt = () => getOrder(new Request(orderUrl, {
      headers: { authorization: "Bearer " + result.accessToken },
    }), params).then(reply => reply.json());
    return { id, receipt, pay: () => pay(signature) };
  }

  try {
    await publishWorkerHeartbeat(seller, { rhizoEnabled: true });

    const firstOrder = await buyOrder();
    assert.equal(buyerSubmissions, 1);
    assert.deepEqual(outgoing.map(call => call.stage), ["probe"], "Checkout only uses the unsigned public pricing probe");
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.deepEqual(purchases.map(purchase => purchase.stage), ["first"]);
    const uncertain = await firstOrder.receipt();
    assert.equal(uncertain.status, "needs_review");
    assert.equal(uncertain.result, undefined);
    assert.deepEqual(uncertain.subcontractSteps.map((step: { status: string }) => step.status), ["pending", "queued"]);
    assert.equal(await claimRefundOrder(seller), null);
    await runSupplierWorkerOnce(wallet);
    assert.equal(purchases.length, 1, "Ambiguous settlement blocks the next purchase and any replacement");
    assert.equal(outgoing.filter(call => call.stage === "dependent").length, 0, "Do not disclose the first output yet");

    const firstReference = purchases[0].id;
    const firstTransfer = delayed.get(firstReference);
    assert.ok(firstTransfer);
    indexed.set(firstReference, firstTransfer);
    await admin.query("UPDATE " + schema + ".taskroute_subcontracts SET checked_at=NULL WHERE order_id=$1 AND position=1",
      [firstOrder.id]);
    await runSupplierWorkerOnce(wallet);
    assert.deepEqual(purchases.map(purchase => purchase.stage), ["first"], "Reconciliation must not rebuy the first output");
    assert.equal((await firstOrder.receipt()).result, undefined);
    await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);

    assert.deepEqual(purchases.map(purchase => purchase.stage), ["first", "dependent"]);
    assert.notEqual(purchases[0].id, purchases[1].id);
    assert.deepEqual(outgoing.filter(call => call.stage === "dependent"), [
      { stage: "dependent", request: rhizoRequest(derivedPrompt), signed: false },
      { stage: "dependent", request: rhizoRequest(derivedPrompt), signed: true },
    ]);
    const delivered = await firstOrder.receipt();
    assert.equal(delivered.status, "delivered");
    assert.ok(delivered.result.content.includes(note));
    assert.ok(delivered.result.content.includes(translation));
    assert.deepEqual(delivered.subcontractSteps.map((step: { transaction: string }) => step.transaction),
      purchases.map(purchase => purchase.id));
    assert.equal(delivered.subcontractSteps[1].inputSource, "prior_text");
    assert.equal(delivered.subcontractSteps[1].input, undefined);
    assert.equal(delivered.subcontractSteps[1].requestHash, undefined);
    assert.equal((await firstOrder.pay()).status, 200);
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(buyerSubmissions, 1);
    assert.equal(purchases.length, 2);

    delayFirst = false;
    const tampered = await buyOrder();
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.equal(purchases.length, 3);
    await admin.query("UPDATE " + schema + ".taskroute_subcontracts SET input=$2 WHERE order_id=$1 AND position=2",
      [tampered.id, JSON.stringify({ kind: "translate", language: "French" })]);
    const callsBeforeTamper = outgoing.length;
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.equal(purchases.length, 3);
    assert.equal(outgoing.length, callsBeforeTamper, "A changed template must fail before an unsigned or signed supplier request");
    const rejected = await tampered.receipt();
    assert.equal(rejected.status, "needs_review");
    assert.equal(rejected.result, undefined);

    invalidFirstOutput = true;
    const invalid = await buyOrder();
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.equal(purchases.length, 4);
    const noOutput = await invalid.receipt();
    assert.equal(noOutput.status, "needs_review");
    assert.equal(noOutput.result, undefined);
    assert.deepEqual(noOutput.subcontractSteps.map((step: { status: string }) => step.status), ["confirmed", "queued"]);
    const callsBeforeMissingOutput = outgoing.length;
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(outgoing.length, callsBeforeMissingOutput, "An indexed debit without a valid first output cannot trigger step two");
    assert.deepEqual(purchases.map(purchase => purchase.stage), ["first", "dependent", "first", "first"]);
    assert.equal(buyerSubmissions, 3);
  } finally {
    for (const env of previous) {
      if (env.previousValue === undefined) delete process.env[env.key];
      else process.env[env.key] = env.previousValue;
    }
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
