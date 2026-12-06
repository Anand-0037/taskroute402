import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PrivateKey, Transaction } from "@x402/hedera";
import { Pool } from "pg";
import { accessToken, buyerOrderView, claimPayment, findOrder } from "../server/orders";
import { publishWorkerHeartbeat } from "../server/worker-readiness";
import { POST as checkout } from "../app/api/checkout/[id]/route";
import { GET as readOrder } from "../app/api/orders/[id]/route";
import { runSupplierWorkerOnce } from "../server/worker";
import { quoteRequest } from "../server/quotes";
import { readRhizoQuote, rhizoCommitment, rhizoProbe, rhizoRequest, rhizoPayTo, rhizoFeePayer } from "../server/rhizo";
import { supplierTransactionKey } from "../server/worker-supplier";

const endpoint = "https://api.rhizo.reza.dev/v1/chat/completions";
const amount = "6901530";
const network = "hedera:testnet";
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64");
function challenge(terms: object = {}) {
  return new Response(null, { status: 402, headers: { "payment-required": encode({
    x402Version: 2, resource: { url: endpoint, mimeType: "application/json" },
    accepts: [{ network, scheme: "exact", asset: "0.0.0", amount, payTo: rhizoPayTo,
      maxTimeoutSeconds: 300, extra: { feePayer: rhizoFeePayer }, ...terms }],
  }) } });
}

test("Rhizo rejects a wrong network, recipient, fee payer, or over-budget quote", async context => {
  let terms: object = {};
  const request = context.mock.method(globalThis, "fetch", async () => challenge(terms));
  assert.equal((await readRhizoQuote(rhizoProbe)).amount, amount);
  for (const denied of [{ network: "hedera:mainnet" }, { payTo: "0.0.1" },
    { extra: { feePayer: "0.0.2" } }, { amount: "8000001" }]) {
    terms = denied;
    await assert.rejects(readRhizoQuote(rhizoProbe));
  }
  terms = {};
  await assert.rejects(readRhizoQuote(rhizoProbe, 6_000_000n));
  assert.equal(request.mock.callCount(), 6);
});

test("Rhizo retries a transient unsigned quote with the same body and never adds a payment header", async context => {
  let status = 503;
  let call = 0;
  const request = context.mock.method(globalThis, "fetch", async (_target: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.body, rhizoRequest(rhizoProbe));
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    return ++call === 2 ? challenge() : new Response(null, { status });
  });
  assert.equal((await readRhizoQuote(rhizoProbe)).amount, amount);
  assert.equal(request.mock.callCount(), 2);
  status = 404;
  await assert.rejects(readRhizoQuote(rhizoProbe), /HTTP 404/);
  assert.equal(request.mock.callCount(), 3);
});

test("private delivery requires both confirmed buyer settlement and completed status", () => {
  const order = { id: "example", status: "delivered", settlement_verified: false, supplier_cost: "0",
    result: { kind: "text", content: "private" } } as Parameters<typeof buyerOrderView>[0];
  assert.equal(buyerOrderView(order).result, undefined);
  assert.equal(buyerOrderView({ ...order, status: "fulfilling", settlement_verified: true }).result, undefined);
  assert.equal(buyerOrderView({ ...order, settlement_verified: true }).result?.content, "private");
});

const databaseUrl = process.env.TASKROUTE_TEST_DATABASE_URL;
test("Rhizo quote never forwards customer text, then one verified order uses one committed POST and a private receipt", {
  skip: !databaseUrl,
}, async context => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = "rhizo_test_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  const isolated = new URL(databaseUrl!);
  isolated.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = isolated.toString();
  process.env.ORDER_ACCESS_SECRET = "this is a local Rhizo order secret";
  process.env.TASKROUTE_RHIZO_TESTNET = "true";
  process.env.TASKROUTE_JOB_COST_TINYBARS = "0";
  const seller = "0.0.1234";
  process.env.HEDERA_SELLER_ACCOUNT_ID = seller;
  await publishWorkerHeartbeat(seller);
  const buyer = "0.0.4321";
  const buyerRef = rhizoFeePayer + "-1796400000-000000042";
  const promptCost = "7500000";
  const prompt = "Explain how a Merkle tree works in simple terms.";
  let supplierRef = "";
  let paidOrderId = "";
  let calls = 0;
  let quotedSample = false;
  let workerChallenge = "";
  const mirror = "https://testnet.mirrornode.hedera.com/api/v1/transactions/";
  const evidence = (tx: string, from: string, to: string, value: string) => Response.json({
    transactions: [{ transaction_id: tx, name: "CRYPTOTRANSFER", result: "SUCCESS", nonce: 0, scheduled: false, token_transfers: [], nft_transfers: [],
      memo_base64: Buffer.from("taskroute:" + paidOrderId).toString("base64"),
      transfers: [{ account: from, amount: -Number(value) }, { account: to, amount: Number(value) }] }],
  });
  context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = String(target);
    if (url === "https://testnet.mirrornode.hedera.com/api/v1/accounts/" + seller) {
      return Response.json({ account: seller, deleted: false, balance: { balance: 100_000_000 } });
    }
    if (url === "https://api.testnet.blocky402.com/supported") {
      return Response.json({ kinds: [{ x402Version: 2, scheme: "exact", network, extra: { feePayer: rhizoFeePayer } }] });
    }
    if (url === mirror + buyerRef) return evidence(buyerRef, buyer, seller, "9600000");
    if (supplierRef && url === mirror + supplierRef) return evidence(supplierRef, seller, rhizoPayTo, promptCost);
    assert.equal(url, endpoint);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    const signature = new Headers(init?.headers).get("payment-signature");
    if (!signature) {
      if (!quotedSample) {
        assert.equal(init?.body, rhizoRequest(rhizoProbe));
        quotedSample = true;
      } else {
        assert.equal(init?.body, rhizoRequest(prompt));
        workerChallenge = String(init?.body);
      }
      return workerChallenge ? challenge({ amount: promptCost }) : challenge();
    }
    assert.equal(init?.body, workerChallenge);
    calls++;
    const payment = JSON.parse(Buffer.from(signature, "base64").toString("utf8"));
    const tx = Transaction.fromBytes(Buffer.from(payment.payload.transaction, "base64"));
    supplierRef = supplierTransactionKey(tx.transactionId?.toString() ?? "") ?? "";
    assert.ok(supplierRef);
    return Response.json({ model: "nvidia/nemotron-3-super-120b",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "A Merkle tree groups hashes so a short proof can verify one item." } }] },
    { headers: { "payment-response": encode({ success: true, network, transaction: supplierRef }) } });
  });
  try {
    const task = "On Hedera Mainnet, " + prompt;
    const fields = { task, network: "hedera:mainnet", maxPrice: "0.1", deadline: "hour" };
    const unavailable = await (await quoteRequest(fields)).json();
    assert.equal(unavailable.requiresTestnetConfirmation, true);
    assert.equal(quotedSample, false);
    const quote = await (await quoteRequest({ ...fields, confirmTestnet: true })).json();
    assert.equal(quote.kind, "matched");
    assert.equal(quote.result, undefined);
    assert.match(quote.inputSharing, /After payment/);
    assert.equal(quote.supplierMinimum, "0.0690153");
    assert.equal(quote.supplierPrice, "Up to 0.08 test HBAR");
    assert.equal(quote.estimatedTotal, "0.096");
    assert.equal(quotedSample, true);
    assert.equal(calls, 0);
    assert.equal(quote.quote.network, network);
    paidOrderId = quote.quote.id;
    const order = await findOrder(paidOrderId);
    assert.ok(order);
    assert.equal(order.supplier_request_hash, rhizoCommitment(prompt));
    const unsigned = await checkout(new Request("http://localhost" + quote.quote.checkoutPath, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accountId: buyer }),
    }), { params: Promise.resolve({ id: paidOrderId }) });
    assert.equal(unsigned.status, 402, await unsigned.text());
    assert.ok(unsigned.headers.has("PAYMENT-REQUIRED"));
    assert.equal(calls, 0);
    const wallet = { account: seller, key: PrivateKey.generateED25519() };
    assert.equal(await runSupplierWorkerOnce(wallet), false, "An unpaid quote cannot run");
    await claimPayment(order.id, buyer, buyerRef, "rhizo-test-fixture");
    const workers = await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);
    assert.equal(workers.filter(Boolean).length, 1);
    assert.equal(calls, 1);
    const saved = (await findOrder(order.id))!;
    assert.equal(saved.status, "delivered");
    assert.equal(saved.supplier_cost, promptCost);
    const path = "http://localhost/api/orders/" + order.id;
    const args = { params: Promise.resolve({ id: order.id }) };
    assert.equal((await readOrder(new Request(path), args)).status, 404);
    const receipt = await readOrder(new Request(path, { headers: { Authorization: "Bearer " + accessToken(saved) } }), args);
    assert.equal(receipt.status, 200);
    assert.equal((await receipt.json()).result.content, "A Merkle tree groups hashes so a short proof can verify one item.");
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(calls, 1);
  } finally {
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
