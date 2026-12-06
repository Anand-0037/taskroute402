import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { AccountId, Hbar, PrivateKey, Transaction, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { Pool } from "pg";
import { POST as checkout } from "../app/api/checkout/[id]/route";
import { GET as getOrder } from "../app/api/orders/[id]/route";
import { POST as requestQuote } from "../app/api/quote/route";
import { encode, facilitator } from "../server/hedera-payments";
import { findOrder } from "../server/orders";
import { rhizoFeePayer, rhizoPayTo, rhizoProbe, rhizoRequest } from "../server/rhizo";
import { scoutbookFeePayer, scoutbookPayTo } from "../server/scoutbook";
import { runSupplierWorkerOnce } from "../server/worker";
import { publishWorkerHeartbeat } from "../server/worker-readiness";
import { supplierTransactionKey } from "../server/worker-supplier";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;
const origin = "http://localhost:4372";
const network = "hedera:testnet";
const seller = "0.0.1061";
const buyer = "0.0.1062";
const scoutbook = "https://scoutbook-agent.fly.dev/testnet/api/feed";
const rhizo = "https://api.rhizo.reza.dev/v1/chat/completions";
const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const shortlistTask = "Find open crypto contests and bounties";
const writingTask = "write a short welcome note";
const opportunityTitle = "Protocol builders challenge";
const opportunityUrl = "https://earn.superteam.fun/listing/protocol-builders";
const note = "Welcome to the group. It is good to have you here.";
const price = { scoutbook: "5000000", rhizo: "7000000" };
type Provider = keyof typeof price;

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

function supplierChallenge(provider: Provider) {
  const [url, payTo, feePayer] = provider === "scoutbook" ? [scoutbook, scoutbookPayTo, scoutbookFeePayer] : [rhizo, rhizoPayTo, rhizoFeePayer];
  return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": encode({
    x402Version: 2, resource: { url, mimeType: "application/json" },
    accepts: [{ scheme: "exact", network, asset: "0.0.0", amount: price[provider],
      payTo, maxTimeoutSeconds: 300, extra: { feePayer } }],
  }) } });
}

test("Scoutbook checkout combines independent supplier steps or free Hedera lookups", { skip: !connection }, async t => {
  const schema = "scoutbook_independent_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: connection });
  const scopedDatabase = new URL(connection!);
  scopedDatabase.searchParams.set("options", "-c search_path=" + schema);
  await admin.query("CREATE SCHEMA " + schema);
  const fixture = {
    DATABASE_URL: scopedDatabase.toString(),
    HEDERA_SELLER_ACCOUNT_ID: seller,
    ORDER_ACCESS_SECRET: "isolated independent Scoutbook order fixture",
    TASKROUTE_BUILD_SHA: "a".repeat(40),
    TASKROUTE_ORIGIN: origin,
    TASKROUTE_CHECKOUT_UPSTREAM: "",
    TASKROUTE_RHIZO_TESTNET: "true",
    TASKROUTE_SCOUTBOOK_TESTNET: "true",
    TASKROUTE_JOB_COST_TINYBARS: "0",
  };
  const previous = Object.keys(fixture).map(key => ({ key, previousValue: process.env[key] }));
  Object.assign(process.env, fixture);

  const wallet = { account: seller, key: PrivateKey.generateED25519() };
  const buyerKey = PrivateKey.generateED25519();
  const indexed = new Map<string, object>();
  const outgoing: { provider: Provider; prompt?: string; signed: boolean }[] = [];
  const purchases: { provider: Provider; id: string }[] = [];
  const opportunityDeadline = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  let buyerSubmissions = 0;
  let scoutbookAvailable = true;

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
    if (endpoint === mirror + "/network/exchangerate") return Response.json({
      current_rate: { cent_equivalent: 12, hbar_equivalent: 1,
        expiration_time: Math.floor(Date.now() / 1000) + 3600 },
    });
    if (endpoint.startsWith(mirror + "/transactions/")) {
      const record = indexed.get(endpoint.slice((mirror + "/transactions/").length));
      return record ? Response.json({ transactions: [record] }) : new Response(null, { status: 404 });
    }
    if (!scoutbookAvailable && endpoint !== scoutbook && endpoint !== rhizo) {
      assert.equal(init?.body, undefined);
      assert.equal(new Headers(init?.headers).has("payment-signature"), false);
      return new Response(null, { status: 503 });
    }
    assert.ok(endpoint === scoutbook || endpoint === rhizo, "A test order must never contact an unmocked service");
    const signature = new Headers(init?.headers).get("payment-signature");
    if (endpoint === scoutbook) {
      assert.ok(!init?.method || init.method === "GET");
      assert.equal(init?.body, undefined, "The buyer's task must stay inside TaskRoute's quote service");
      outgoing.push({ provider: "scoutbook", signed: Boolean(signature) });
      if (!signature) return scoutbookAvailable ? supplierChallenge("scoutbook") : new Response(null, { status: 503 });
      const id = signedReference(signature);
      purchases.push({ provider: "scoutbook", id });
      indexed.set(id, transferRecord(id, seller, scoutbookPayTo, price.scoutbook));
      return Response.json({
        at: new Date().toISOString(), count: 1, errors: [],
        items: [{
          source: "superteam", title: opportunityTitle, deadline: opportunityDeadline, prizeUsd: 300, score: 61,
          url: opportunityUrl,
        }],
      }, { headers: { "payment-response": encode({ success: true, network, transaction: id }) } });
    }

    assert.equal(typeof init?.body, "string");
    const request = init?.body as string;
    const prompt = JSON.parse(request).messages[0].content as string;
    outgoing.push({ provider: "rhizo", prompt, signed: Boolean(signature) });
    if (request === rhizoRequest(rhizoProbe)) {
      assert.equal(signature, null, "A public Rhizo pricing probe must never pay");
      return supplierChallenge("rhizo");
    }
    assert.equal(prompt.toLowerCase().replace(/[.!?]$/, ""), writingTask, "An independent writer gets just the original text step");
    assert.ok(!prompt.includes(opportunityTitle) && !prompt.includes(opportunityUrl));
    if (!signature) return supplierChallenge("rhizo");

    const id = signedReference(signature);
    purchases.push({ provider: "rhizo", id });
    indexed.set(id, transferRecord(id, seller, rhizoPayTo, price.rhizo));
    return Response.json({
      model: "nvidia/nemotron-3-super-120b",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: note } }],
    }, { headers: { "payment-response": encode({ success: true, network, transaction: id }) } });
  });

  async function buyOrder(task: string, expected: readonly Provider[], mixed = false) {
    const response = await requestQuote(new Request(origin + "/api/quote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ task, maxPrice: "0.35", deadline: "hour", network }),
    }));
    assert.equal(response.status, 200, await response.clone().text());
    const quote = await response.json();
    assert.equal(quote.kind, "matched", JSON.stringify(quote));
    assert.equal(quote.capabilityId, mixed ? "mixed-work" : "composed-work", JSON.stringify(quote));
    const id = quote.quote?.id;
    assert.equal(typeof id, "string", JSON.stringify(quote));
    const stored = await findOrder(id);
    assert.ok(stored);
    let writingInput: string | undefined;
    if (mixed) {
      assert.equal(stored.subcontract_kind, "mixed_work");
      assert.equal(stored.supplier_provider, "scoutbook");
      assert.equal(stored.pair, "SCOUTBOOK");
      assert.deepEqual(stored.mixed_lookups, [{ kind: "exchange-rate" }]);
    } else {
      assert.equal(stored.subcontract_kind, "composed_independent_scoutbook");
      const steps = await admin.query("SELECT position, provider, input, input_source, budget_tinybars FROM " + schema +
        ".taskroute_subcontracts WHERE order_id=$1 ORDER BY position", [id]);
      assert.deepEqual(steps.rows.map(step => [step.position, step.provider, step.input_source]),
        expected.map((provider, index) => [index + 1, provider, null]));
      const caps = steps.rows.map((step, index) => {
        assert.ok(BigInt(step.budget_tinybars) >= BigInt(price[expected[index]]));
        return BigInt(step.budget_tinybars);
      });
      assert.equal(caps[0] + caps[1], BigInt(stored.supplier_budget));
      writingInput = steps.rows.find(step => step.provider === "rhizo")?.input;
      assert.ok(typeof writingInput === "string");
      assert.equal(writingInput.toLowerCase().replace(/[.!?]$/, ""), writingTask);

    }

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
    return { id, receipt, pay: () => pay(signature), buyerReference, writingInput };
  }

  try {
    await publishWorkerHeartbeat(seller, { rhizoEnabled: true });

    for (const { task, providers } of [
      { task: shortlistTask + ", and " + writingTask + ".", providers: ["scoutbook", "rhizo"] },
      { task: "Write a short welcome note, and find open crypto contests and bounties.", providers: ["rhizo", "scoutbook"] },
    ] as const) {
      const purchaseStart = purchases.length;
      const callsStart = outgoing.length;
      const order = await buyOrder(task, providers);
      assert.equal(purchases.length, purchaseStart, "An unsigned quote and buyer settlement do not spend supplier funds");
      assert.ok(outgoing.slice(callsStart).every(call => !call.signed && (call.provider !== "rhizo" || call.prompt === rhizoProbe)));

      assert.equal(await runSupplierWorkerOnce(wallet), true);
      assert.deepEqual(purchases.slice(purchaseStart).map(purchase => purchase.provider), [providers[0]]);
      assert.equal((await order.receipt()).result, undefined, "The buyer receipt waits for both results");

      assert.equal(await runSupplierWorkerOnce(wallet), true);
      const bought = purchases.slice(purchaseStart);
      assert.deepEqual(bought.map(purchase => purchase.provider), providers);
      assert.notEqual(bought[0].id, bought[1].id);
      const rhizoCalls = outgoing.slice(callsStart).filter(call => call.provider === "rhizo" && call.prompt !== rhizoProbe);
      assert.deepEqual(rhizoCalls.map(call => call.signed), [false, true]);
      assert.deepEqual(rhizoCalls.map(call => call.prompt), [order.writingInput, order.writingInput],
        "Both supplier calls must use the original approved writing input.");

      const delivered = await order.receipt();
      assert.equal(delivered.status, "delivered");
      assert.equal(delivered.capabilityId, "composed-work");
      assert.equal(delivered.transaction, order.buyerReference);
      assert.ok(delivered.result.content.includes(note));
      assert.ok(delivered.result.content.includes(opportunityTitle));
      assert.ok(delivered.result.content.includes(opportunityUrl));
      assert.deepEqual(delivered.subcontractSteps.map((step: { transaction: string }) => step.transaction), bought.map(step => step.id));
      assert.deepEqual(delivered.subcontractSteps.map((step: { provider: string }) => step.provider), providers);
      assert.equal((await findOrder(order.id))?.supplier_cost, "12000000");
      assert.equal((await order.pay()).status, 200);
      assert.equal(await runSupplierWorkerOnce(wallet), false);
      assert.equal(purchases.length, purchaseStart + 2, "Replaying the buyer request cannot hire either supplier again");
    }
    const mixed = await buyOrder("Show the Hedera network fee conversion; " + shortlistTask, ["scoutbook"], true);
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    const mixedReceipt = await mixed.receipt();
    assert.equal(mixedReceipt.status, "delivered", JSON.stringify(mixedReceipt));
    assert.equal(mixedReceipt.capabilityId, "mixed-work");
    assert.ok(mixedReceipt.result.content.includes(opportunityUrl));
    assert.equal(mixedReceipt.result.lookupResults[0].kind, "exchange-rate");
    assert.equal(purchases.length, 5);
    assert.equal(purchases.at(-1)?.provider, "scoutbook");
    assert.equal(buyerSubmissions, 3);
    scoutbookAvailable = false;
    const beforeOutage = (await admin.query("SELECT count(*) FROM " + schema + ".taskroute_orders")).rows[0].count;
    const response = await requestQuote(new Request(origin + "/api/quote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "Write a short welcome note, and find open crypto contests and bounties.",
        maxPrice: "0.35", deadline: "hour", network }),
    }));
    assert.equal(response.status, 503);
    const blocked = await response.json();
    assert.match(blocked.message, /^Step 2 could not get eligible supplier terms/);
    assert.equal(blocked.quote, undefined);
    assert.equal(blocked.supplierDiscovery.network, network);
    assert.equal((await admin.query("SELECT count(*) FROM " + schema + ".taskroute_orders")).rows[0].count, beforeOutage);
    assert.equal(buyerSubmissions, 3);
    assert.equal(purchases.length, 5);
  } finally {
    for (const env of previous) {
      if (env.previousValue === undefined) delete process.env[env.key];
      else process.env[env.key] = env.previousValue;
    }
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
