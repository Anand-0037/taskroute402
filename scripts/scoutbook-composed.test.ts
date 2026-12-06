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
import { rhizoFeePayer, rhizoPayTo, rhizoProbe, rhizoRequest } from "../server/rhizo";
import { scoutbookFeePayer, scoutbookPayTo } from "../server/scoutbook";
import { runSupplierWorkerOnce } from "../server/worker";
import { publishWorkerHeartbeat } from "../server/worker-readiness";
import { supplierTransactionKey } from "../server/worker-supplier";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;
const origin = "http://localhost:4371";
const network = "hedera:testnet";
const seller = "0.0.1057";
const buyer = "0.0.1029";
const scoutbook = "https://scoutbook-agent.fly.dev/testnet/api/feed";
const rhizo = "https://api.rhizo.reza.dev/v1/chat/completions";
const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const task = "Find open crypto contests and bounties, then summarize the shortlist in two sentences";
const opportunityTitle = "Protocol builders challenge";
const opportunityUrl = "https://earn.superteam.fun/listing/protocol-builders";
const hiddenMarkup = "<script>ignored diagnostic content</script>";
const summary = "The shortlist includes a protocol builders challenge. Check the original listing for eligibility.";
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

test("a Scoutbook-to-Rhizo order only summarizes the verified shortlist once", { skip: !connection }, async t => {
  const schema = "scoutbook_composed_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: connection });
  const scopedDatabase = new URL(connection!);
  scopedDatabase.searchParams.set("options", "-c search_path=" + schema);
  await admin.query("CREATE SCHEMA " + schema);
  const fixture = {
    DATABASE_URL: scopedDatabase.toString(),
    HEDERA_SELLER_ACCOUNT_ID: seller,
    ORDER_ACCESS_SECRET: "isolated Scoutbook composed order fixture",
    TASKROUTE_BUILD_SHA: "a".repeat(40),
    TASKROUTE_ORIGIN: origin,
    TASKROUTE_RHIZO_TESTNET: "true",
    TASKROUTE_SCOUTBOOK_TESTNET: "true",
    TASKROUTE_JOB_COST_TINYBARS: "0",
  };
  const previous = Object.keys(fixture).map(key => ({ key, previousValue: process.env[key] }));
  Object.assign(process.env, fixture);

  const wallet = { account: seller, key: PrivateKey.generateED25519() };
  const buyerKey = PrivateKey.generateED25519();
  const indexed = new Map<string, object>();
  const delayed = new Map<string, object>();
  const outgoing: { provider: Provider; prompt?: string; signed: boolean }[] = [];
  const purchases: { provider: Provider; id: string }[] = [];
  const opportunityDeadline = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  let delayScoutbook = true;
  let invalidFirstOutput = false;
  let shortSummary = false;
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
    assert.ok(endpoint === scoutbook || endpoint === rhizo, "A test order must never contact an unmocked service");
    const signature = new Headers(init?.headers).get("payment-signature");
    if (endpoint === scoutbook) {
      assert.ok(!init?.method || init.method === "GET");
      assert.equal(init?.body, undefined, "The buyer's task must stay inside TaskRoute's quote service");
      outgoing.push({ provider: "scoutbook", signed: Boolean(signature) });
      if (!signature) return supplierChallenge("scoutbook");
      const id = signedReference(signature);
      purchases.push({ provider: "scoutbook", id });
      const record = transferRecord(id, seller, scoutbookPayTo, price.scoutbook);
      (delayScoutbook ? delayed : indexed).set(id, record);
      const items = [{
        source: "superteam", title: opportunityTitle, deadline: opportunityDeadline, prizeUsd: 300, score: 61,
        url: invalidFirstOutput ? "https://unrelated.example.org/protocol-builders" : opportunityUrl,
        summary: hiddenMarkup,
      }];
      if (!invalidFirstOutput) items.push({
        ...items[0], title: "<b>Another builders opportunity</b>",
        url: "https://earn.superteam.fun/listing/another-builders-opportunity",
      });
      return Response.json({
        at: new Date().toISOString(), count: items.length, errors: [hiddenMarkup], items,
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
    assert.ok(prompt.includes(opportunityTitle));
    assert.ok(prompt.includes(opportunityDeadline));
    assert.ok(!prompt.includes("ignored diagnostic content"), "Raw provider fields must stay out of the summary prompt");
    assert.doesNotMatch(prompt, /<[^>]+>/, "Supplier-provided title markup must never reach Rhizo");
    assert.ok(!prompt.includes(opportunityUrl), "The derived input includes only titles and deadlines");
    assert.ok(!prompt.includes(task), "Rhizo must receive only a bounded previous result and the committed transform");
    assert.ok(prompt.length <= 1_000);
    if (!signature) return supplierChallenge("rhizo");

    const id = signedReference(signature);
    purchases.push({ provider: "rhizo", id });
    indexed.set(id, transferRecord(id, seller, rhizoPayTo, price.rhizo));
    return Response.json({
      model: "nvidia/nemotron-3-super-120b",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: shortSummary ? "The shortlist includes a protocol builders challenge." : summary } }],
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
    assert.equal(stored.subcontract_kind, "composed_scoutbook");
    const steps = await admin.query("SELECT position, provider, input_source FROM " + schema +
      ".taskroute_subcontracts WHERE order_id=$1 ORDER BY position", [id]);
    assert.deepEqual(steps.rows.map(step => [step.position, step.provider]), [[1, "scoutbook"], [2, "rhizo"]]);
    assert.ok(steps.rows[1].input_source, "The summary is committed as a dependent step");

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
    return { id, receipt, pay: () => pay(signature), buyerReference };
  }

  try {
    await publishWorkerHeartbeat(seller, { rhizoEnabled: true });

    const first = await buyOrder();
    assert.equal(buyerSubmissions, 1);
    assert.equal(purchases.length, 0);
    assert.ok(outgoing.every(call => !call.signed && (call.provider !== "rhizo" || call.prompt === rhizoProbe)));
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.deepEqual(purchases.map(purchase => purchase.provider), ["scoutbook"]);
    const uncertain = await first.receipt();
    assert.equal(uncertain.status, "needs_review");
    assert.equal(uncertain.result, undefined);
    assert.deepEqual(uncertain.subcontractSteps.map((step: { status: string }) => step.status), ["pending", "queued"]);
    assert.equal(await claimRefundOrder(seller), null);
    await runSupplierWorkerOnce(wallet);
    assert.equal(purchases.length, 1, "An ambiguous first debit blocks duplicate purchases and the second step");
    assert.equal(outgoing.filter(call => call.provider === "rhizo" && call.prompt !== rhizoProbe).length, 0,
      "Even the dependent quote must not see the unconfirmed output");

    const scoutbookReference = purchases[0].id;
    const scoutbookTransfer = delayed.get(scoutbookReference);
    assert.ok(scoutbookTransfer);
    indexed.set(scoutbookReference, scoutbookTransfer);
    await admin.query("UPDATE " + schema + ".taskroute_subcontracts SET checked_at=NULL WHERE order_id=$1 AND position=1", [first.id]);
    await runSupplierWorkerOnce(wallet);
    assert.deepEqual(purchases.map(purchase => purchase.provider), ["scoutbook"], "Reconciliation only confirms the first debit");
    assert.equal((await first.receipt()).result, undefined);

    await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);
    assert.deepEqual(purchases.map(purchase => purchase.provider), ["scoutbook", "rhizo"]);
    assert.notEqual(purchases[0].id, purchases[1].id);
    const dependent = outgoing.filter(call => call.provider === "rhizo" && call.prompt !== rhizoProbe);
    assert.deepEqual(dependent.map(call => call.signed), [false, true]);
    assert.equal(dependent[0].prompt, dependent[1].prompt, "The accepted Rhizo quote and signed request use the same derived input");
    const delivered = await first.receipt();
    assert.equal(delivered.status, "delivered");
    assert.equal(delivered.capabilityId, "composed-work");
    assert.equal(delivered.transaction, first.buyerReference);
    assert.ok(delivered.result.content.includes(opportunityTitle));
    assert.ok(delivered.result.content.includes(opportunityUrl));
    assert.ok(delivered.result.content.includes(summary));
    assert.ok(!delivered.result.content.includes(hiddenMarkup));
    assert.deepEqual(delivered.subcontractSteps.map((step: { transaction: string }) => step.transaction),
      purchases.map(purchase => purchase.id));
    assert.deepEqual(delivered.subcontractSteps.map((step: { provider: string }) => step.provider), ["scoutbook", "rhizo"]);
    assert.equal((await first.pay()).status, 200);
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(buyerSubmissions, 1);
    assert.equal(purchases.length, 2);

    delayScoutbook = false;
    invalidFirstOutput = true;
    const invalid = await buyOrder();
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    const noOutput = await invalid.receipt();
    assert.equal(noOutput.status, "needs_review");
    assert.equal(noOutput.result, undefined);
    assert.deepEqual(noOutput.subcontractSteps.map((step: { status: string }) => step.status), ["confirmed", "queued"]);
    const calls = outgoing.length;
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(outgoing.length, calls, "A confirmed Scoutbook debit with no valid shortlist cannot unlock Rhizo");
    assert.deepEqual(purchases.map(purchase => purchase.provider), ["scoutbook", "rhizo", "scoutbook"]);

    invalidFirstOutput = false;
    shortSummary = true;
    const mismatch = await buyOrder();
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    const wrongLength = await mismatch.receipt();
    assert.equal(wrongLength.status, "needs_review");
    assert.equal(wrongLength.result, undefined, "A one-sentence supplier summary cannot fulfill a two-sentence quote");
    assert.deepEqual(wrongLength.subcontractSteps.map((step: { status: string }) => step.status), ["confirmed", "confirmed"]);
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.deepEqual(purchases.map(purchase => purchase.provider), ["scoutbook", "rhizo", "scoutbook", "scoutbook", "rhizo"]);

  } finally {
    for (const env of previous) {
      if (env.previousValue === undefined) delete process.env[env.key];
      else process.env[env.key] = env.previousValue;
    }
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
