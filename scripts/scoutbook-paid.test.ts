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
import { scoutbookFeePayer, scoutbookPayTo } from "../server/scoutbook";
import { runSupplierWorkerOnce } from "../server/worker";
import { publishWorkerHeartbeat } from "../server/worker-readiness";
import { supplierTransactionKey } from "../server/worker-supplier";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;
const origin = "http://localhost:4368";
const network = "hedera:testnet";
const seller = "0.0.1055";
const buyer = "0.0.1027";
const supplier = "https://scoutbook-agent.fly.dev/testnet/api/feed";
const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const task = "Find open crypto contests and bounties";
const supplierAmount = "5000000";
const eventUrl = "https://earn.superteam.fun/listing/sample-opportunity";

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

function supplierChallenge(amount: string) {
  return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": encode({
    x402Version: 2, resource: { url: supplier, mimeType: "application/json" },
    accepts: [{ scheme: "exact", network, asset: "0.0.0", amount,
      payTo: scoutbookPayTo, maxTimeoutSeconds: 300, extra: { feePayer: scoutbookFeePayer } }],
  }) } });
}

test("Scoutbook checkout buys a validated shortlist once and stops at unsafe terms or output", { skip: !connection }, async t => {
  const schema = "scoutbook_paid_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: connection });
  const scopedDatabase = new URL(connection!);
  scopedDatabase.searchParams.set("options", "-c search_path=" + schema);
  await admin.query("CREATE SCHEMA " + schema);
  const fixture = {
    DATABASE_URL: scopedDatabase.toString(),
    HEDERA_SELLER_ACCOUNT_ID: seller,
    ORDER_ACCESS_SECRET: "isolated Scoutbook checkout fixture only",
    TASKROUTE_BUILD_SHA: "b".repeat(40),
    TASKROUTE_ORIGIN: origin,
    TASKROUTE_SCOUTBOOK_TESTNET: "true",
    TASKROUTE_JOB_COST_TINYBARS: "0",
  };
  const previous = Object.keys(fixture).map(key => ({ key, previousValue: process.env[key] }));
  Object.assign(process.env, fixture);

  const wallet = { account: seller, key: PrivateKey.generateED25519() };
  const buyerKey = PrivateKey.generateED25519();
  const indexed = new Map<string, object>();
  const purchases: string[] = [];
  let quotedCost = supplierAmount;
  let validPublisher = true;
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
      kinds: [{ x402Version: 2, network, scheme: "exact", extra: { feePayer: scoutbookFeePayer } }],
    });
    if (endpoint.startsWith(mirror + "/transactions/")) {
      const record = indexed.get(endpoint.slice((mirror + "/transactions/").length));
      return record ? Response.json({ transactions: [record] }) : new Response(null, { status: 404 });
    }
    assert.equal(endpoint, supplier, "A test order must never contact an unmocked service");
    assert.ok(!init?.method || init.method === "GET");
    assert.equal(init?.body, undefined, "The buyer's task must stay inside TaskRoute");
    const signature = new Headers(init?.headers).get("payment-signature");
    if (!signature) return supplierChallenge(quotedCost);

    const { payload } = JSON.parse(Buffer.from(signature, "base64").toString("utf8"));
    const id = reference(payload.transaction);
    purchases.push(id);
    indexed.set(id, transferRecord(id, seller, scoutbookPayTo, supplierAmount));
    return Response.json({
      at: new Date().toISOString(), count: 1, errors: [],
      items: [{
        source: "superteam", title: "Example Web3 opportunity",
        url: validPublisher ? eventUrl : "https://unrelated.example.org/sample-opportunity",
        deadline: new Date(Date.now() + 48 * 60 * 60_000).toISOString().slice(0, 10), prizeUsd: 300, score: 61,
      }],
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
    assert.equal(quote.capabilityId, "crypto-opportunities", JSON.stringify(quote));
    const id = quote.quote?.id;
    assert.equal(typeof id, "string", JSON.stringify(quote));
    const stored = await findOrder(id);
    assert.ok(stored);
    assert.equal(stored.subcontract_kind, "scoutbook_feed");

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
      .setTransactionId(TransactionId.generate(AccountId.fromString(scoutbookFeePayer)))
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

  async function checkFullRefund(id: string, amount: string) {
    await admin.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '5 seconds' WHERE id=$1", [id]);
    const refund = await claimRefundOrder(seller);
    assert.equal(refund?.id, id);
    assert.equal(refund.amount, amount);
    assert.equal(refund.refund_tx, null);
  }

  try {
    await publishWorkerHeartbeat(seller, { rhizoEnabled: false });

    const first = await buyOrder();
    assert.equal((await first.receipt()).result, undefined);
    assert.equal(purchases.length, 0);
    const claims = await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);
    assert.deepEqual(claims.sort(), [false, true]);
    assert.equal(purchases.length, 1);
    const delivered = await first.receipt();
    assert.equal(delivered.status, "delivered");
    assert.equal(delivered.capabilityId, "crypto-opportunities");
    assert.match(delivered.result.content, /Example Web3 opportunity/);
    assert.ok(delivered.result.content.includes("Source: " + eventUrl));
    assert.equal(delivered.transaction, first.buyerReference);
    assert.equal(delivered.supplierTransaction, purchases[0]);
    assert.equal((await findOrder(first.id))?.supplier_cost, supplierAmount);
    assert.equal((await first.pay()).status, 200);
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(buyerSubmissions, 1);

    const repriced = await buyOrder();
    quotedCost = "5000001";
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.equal(purchases.length, 1, "A changed supplier price must never create a debit");
    const rejected = await repriced.receipt();
    assert.equal(rejected.status, "needs_review");
    assert.equal(rejected.result, undefined);
    assert.equal((await findOrder(repriced.id))?.supplier_tx, null);
    await checkFullRefund(repriced.id, repriced.amount);

    quotedCost = supplierAmount;
    validPublisher = false;
    const unsafeResult = await buyOrder();
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.equal(purchases.length, 2);
    const failed = await unsafeResult.receipt();
    assert.equal(failed.status, "needs_review");
    assert.equal(failed.result, undefined);
    const checked = await findOrder(unsafeResult.id);
    assert.equal(checked?.supplier_tx, purchases[1]);
    assert.equal(checked?.supplier_cost, supplierAmount, "Count a confirmed supplier debit even when the result fails validation");
    await checkFullRefund(unsafeResult.id, unsafeResult.amount);
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(purchases.length, 2, "Refund review must never create a duplicate purchase");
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
