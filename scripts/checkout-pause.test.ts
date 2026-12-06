import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { AccountId, Hbar, PrivateKey, Transaction, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { Wallet } from "ethers";
import { Pool } from "pg";
import { GET as evmTerms, POST as evmCheckout } from "../app/api/checkout/[id]/evm/route";
import { POST as nativeCheckout } from "../app/api/checkout/[id]/route";
import { GET as getOrder } from "../app/api/orders/[id]/route";
import { POST as requestQuote } from "../app/api/quote/route";
import { evmIntentMessage } from "../lib/evm-checkout";
import { encode, facilitator, paymentRequirement } from "../server/hedera-payments";
import { CheckoutPaused, checkoutIntakePaused, findEvmIntent, findOrder, issueQuote, readCheckoutControl, reserveCheckout, setCheckoutPaused,
  type StoredOrder } from "../server/orders";
import { probeReadiness } from "../server/readiness-probe";
import { runSupplierWorkerOnce } from "../server/worker";
import { publishWorkerHeartbeat } from "../server/worker-readiness";
import { supplierPayTo, supplierTransactionKey } from "../server/worker-supplier";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;
const origin = "http://localhost:4370";
const network = "hedera:testnet";
const seller = "0.0.1059";
const buyer = "0.0.1029";
const feePayer = "0.0.7162784";
const sellerEvm = "0x" + "2".repeat(40);
const task = "Get a current BTC/USD market snapshot";
const supplier = "https://oracle7-production.up.railway.app/quote/BTC-USD";
const supplierAmount = "1000000";
const mirror = "https://testnet.mirrornode.hedera.com/api/v1";

function reference(bytes: string) {
  const transaction = Transaction.fromBytes(Buffer.from(bytes, "base64"));
  const id = supplierTransactionKey(transaction.transactionId?.toString() ?? "");
  assert.ok(id);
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

function routeArgs(id: string) {
  return { params: Promise.resolve({ id }) };
}

function callNative(id: string, signature?: string) {
  return nativeCheckout(new Request(origin + "/api/checkout/" + id, {
    method: "POST", headers: { "content-type": "application/json", ...(signature && { "payment-signature": signature }) },
    body: JSON.stringify({ accountId: buyer }),
  }), routeArgs(id));
}

async function signFixture(order: StoredOrder, key: PrivateKey) {
  const transaction = new TransferTransaction()
    .setTransactionId(TransactionId.generate(AccountId.fromString(feePayer)))
    .setTransactionValidDuration(120).setNodeAccountIds([AccountId.fromString("0.0.3")])
    .setTransactionMemo("taskroute:" + order.id)
    .addHbarTransfer(buyer, Hbar.fromTinybars("-" + order.amount))
    .addHbarTransfer(seller, Hbar.fromTinybars(order.amount)).freeze();
  await transaction.sign(key);
  const bytes = Buffer.from(transaction.toBytes()).toString("base64");
  return {
    id: reference(bytes),
    signature: encode({
      x402Version: 2, resource: { url: origin + "/api/checkout/" + order.id },
      accepted: paymentRequirement(order), payload: { transaction: bytes },
    }),
  };
}

async function quoteSnapshot() {
  return requestQuote(new Request(origin + "/api/quote", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ task, maxPrice: "0.25", deadline: "hour", network }),
  }));
}

async function savedQuote() {
  const response = await quoteSnapshot();
  assert.equal(response.status, 200, await response.clone().text());
  const quoted = await response.json();
  assert.equal(quoted.capabilityId, "market-snapshot");
  assert.equal(typeof quoted.quote?.id, "string", JSON.stringify(quoted));
  const order = await findOrder(quoted.quote.id);
  assert.ok(order);
  return order;
}

test("operator pause stops new checkout and preserves payment recovery and fulfillment", { skip: !connection }, async t => {
  const schema = "checkout_pause_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: connection });
  const scoped = new URL(connection!);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  await admin.query("CREATE SCHEMA " + schema);
  const fixture = {
    DATABASE_URL: scoped.toString(), HEDERA_SELLER_ACCOUNT_ID: seller,
    ORDER_ACCESS_SECRET: "isolated checkout pause fixture only", TASKROUTE_BUILD_SHA: "d".repeat(40),
    TASKROUTE_ORIGIN: origin, TASKROUTE_CHECKOUT_UPSTREAM: "", TASKROUTE_JOB_COST_TINYBARS: "0",
    TASKROUTE_VOUCH_FALLBACK: "false",
  };
  const previous = Object.entries(fixture).map(([key]) => ({ key, previousValue: process.env[key] }));
  Object.assign(process.env, fixture);

  const signingWallet = { account: seller, key: PrivateKey.generateED25519() };
  const buyerKey = PrivateKey.generateED25519();
  const evmWallet = Wallet.createRandom();
  const evmBuyer = evmWallet.address.toLowerCase();
  const mirrored = new Map<string, object>();
  const purchases: string[] = [];

  t.mock.method(facilitator, "verify", async () => ({ isValid: true }));
  const settle = t.mock.method(facilitator, "settle", async (payment: { payload: { transaction: string } }) => ({
    success: true, network, transaction: reference(payment.payload.transaction),
  }));
  t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const endpoint = String(target);
    if (endpoint === mirror + "/accounts/" + seller) return Response.json({
      account: seller, deleted: false, evm_address: sellerEvm, balance: { balance: 1_000_000_000 },
    });
    if (endpoint === mirror + "/accounts/" + evmBuyer) return Response.json({
      account: buyer, deleted: false, evm_address: evmBuyer, balance: { balance: 100_000_000 },
    });
    if (endpoint === "https://api.testnet.blocky402.com/supported") return Response.json({
      kinds: [{ x402Version: 2, network, scheme: "exact", extra: { feePayer } }],
    });
    if (endpoint.startsWith(mirror + "/transactions/")) {
      const record = mirrored.get(endpoint.slice((mirror + "/transactions/").length));
      return record ? Response.json({ transactions: [record] }) : new Response(null, { status: 404 });
    }
    assert.equal(endpoint, supplier, "The isolated checkout must never contact any real supplier");
    const signature = new Headers(init?.headers).get("payment-signature");
    if (!signature) return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": encode({
      x402Version: 2, resource: { url: supplier, mimeType: "application/json" },
      accepts: [{ scheme: "exact", network, asset: "0.0.0", amount: supplierAmount, payTo: supplierPayTo,
        maxTimeoutSeconds: 90, extra: { feePayer } }],
    }) } });
    const { payload } = JSON.parse(Buffer.from(signature, "base64").toString("utf8"));
    const id = reference(payload.transaction);
    purchases.push(id);
    mirrored.set(id, transferRecord(id, seller, supplierPayTo, supplierAmount));
    return Response.json({ pair: "BTC-USD", price: 123456, source: "Oracle7 test fixture" },
      { headers: { "payment-response": encode({ success: true, network, transaction: id }) } });
  });

  try {
    await publishWorkerHeartbeat(seller);
    assert.equal(await checkoutIntakePaused(seller), false);
    const progressing = await savedQuote();
    const untouched = await savedQuote();
    assert.equal((await callNative(progressing.id)).status, 402);
    const original = await signFixture(progressing, buyerKey);
    const inFlight = await callNative(progressing.id, original.signature);
    assert.equal(inFlight.status, 202, await inFlight.clone().text());
    const pending = await inFlight.json();
    assert.equal(pending.status, "settling");
    assert.equal(settle.mock.callCount(), 1);
    assert.equal(purchases.length, 0);

    await setCheckoutPaused(seller, true);
    assert.equal(await checkoutIntakePaused(seller), true);
    assert.equal(await checkoutIntakePaused("0.0.9029"), false, "The pause belongs to this seller and environment");
    const control = await readCheckoutControl(seller);
    assert.deepEqual([control.openQuotes, control.settlingPayments, control.paidOrFulfilling], [1, 1, 0]);
    const readiness = await probeReadiness();
    assert.equal(readiness.workerReady.testnet, true);
    assert.equal(readiness.checkoutAvailable.testnet, false);
    assert.equal(readiness.testnetCheckoutBlocker, "paused");
    const preview = await quoteSnapshot();
    assert.equal(preview.status, 200, await preview.clone().text());
    assert.equal(preview.headers.has("payment-required"), false);
    const estimate = await preview.json();
    assert.equal(estimate.quote, undefined);
    assert.equal(typeof estimate.estimatedTotal, "string");
    assert.match(estimate.message, /paused/i);
    assert.equal((await admin.query("SELECT count(*) FROM " + schema + ".taskroute_orders")).rows[0].count, "2");
    await assert.rejects(issueQuote({ task, pair: "BTC-USD", payTo: seller, feePayer, amount: untouched.amount,
      supplierBudget: untouched.supplier_budget, expiresAt: untouched.expires_at, deadlineAt: untouched.deadline_at }), CheckoutPaused);
    const unsigned = await callNative(untouched.id);
    assert.equal(unsigned.status, 503, await unsigned.clone().text());
    assert.equal(unsigned.headers.has("payment-required"), false);

    const freshSignedPayment = await signFixture(untouched, buyerKey);
    const newPayment = await callNative(untouched.id, freshSignedPayment.signature);
    assert.equal(newPayment.status, 503, await newPayment.clone().text());
    assert.match((await newPayment.json()).message, /paused/i);
    assert.equal(newPayment.headers.has("payment-response"), false);
    assert.equal(settle.mock.callCount(), 1, "A valid new signature must not bypass the pause");

    const proof = createHash("sha256").update("a".repeat(64)).digest("hex");
    const intent = { buyer: evmBuyer, proof };
    const signature = await evmWallet.signMessage(evmIntentMessage(untouched.id, proof, untouched.amount));
    const endpoint = origin + "/api/checkout/" + untouched.id + "/evm";
    const terms = await evmTerms(new Request(endpoint), routeArgs(untouched.id));
    assert.equal(terms.status, 503, await terms.clone().text());
    const prepare = await evmCheckout(new Request(endpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ prepare: true, from: evmBuyer, proof, signature }),
    }), routeArgs(untouched.id));
    assert.equal(prepare.status, 503, await prepare.clone().text());
    const rejected = await prepare.json();
    assert.equal(rejected.to, undefined);
    assert.match(rejected.message, /paused/i);
    await assert.rejects(reserveCheckout(untouched, "native"), CheckoutPaused);
    await assert.rejects(reserveCheckout(untouched, "evm", intent), CheckoutPaused);
    assert.equal((await findOrder(untouched.id))?.payment_tx, null);
    assert.equal((await findEvmIntent(untouched.id))?.treasury_hold_until, null);

    mirrored.set(original.id, transferRecord(original.id, buyer, seller, progressing.amount, progressing.id));
    const recovered = await callNative(progressing.id, original.signature);
    assert.equal(recovered.status, 200, await recovered.clone().text());
    const accepted = await recovered.json();
    assert.equal(accepted.status, "paid");
    assert.equal(settle.mock.callCount(), 1, "Recovery must reuse the recorded original transaction");
    assert.equal(await runSupplierWorkerOnce(signingWallet), true);
    assert.equal(purchases.length, 1, "Already-paid work must fulfill during an intake pause");
    const receipt = await getOrder(new Request(origin + "/api/orders/" + progressing.id, {
      headers: { authorization: "Bearer " + accepted.accessToken },
    }), routeArgs(progressing.id));
    assert.equal(receipt.status, 200);
    const delivered = await receipt.json();
    assert.equal(delivered.status, "delivered");
    assert.equal(delivered.transaction, original.id);
    assert.equal(delivered.supplierTransaction, purchases[0]);
    assert.match(delivered.result.content, /BTC-USD market snapshot/);

    await setCheckoutPaused(seller, false);
    assert.equal(await checkoutIntakePaused(seller), false);
    const resumed = await savedQuote();
    assert.notEqual(resumed.id, untouched.id);
    assert.equal((await callNative(resumed.id)).status, 402);
    assert.equal(settle.mock.callCount(), 1);

    // A paused quote still needs the historical refund allowance used by payable quotes.
    await admin.query("UPDATE " + schema + ".taskroute_orders SET status='refunded', settlement_verified=true, " +
      "refund_fee=200000, updated_at=now() WHERE id=$1", [untouched.id]);
    await setCheckoutPaused(seller, true);
    const pausedEstimate = await (await quoteSnapshot()).json();
    assert.equal(pausedEstimate.quote, undefined);
    assert.equal(pausedEstimate.estimate.refundLoss, "0.002");
    assert.equal(pausedEstimate.estimatedTotal, "0.017");
  } finally {
    for (const env of previous) {
      if (env.previousValue === undefined) delete process.env[env.key];
      else process.env[env.key] = env.previousValue;
    }
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
