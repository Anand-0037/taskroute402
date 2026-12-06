import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { PrivateKey, Transaction } from "@x402/hedera";
import { POST as checkout } from "../app/api/checkout/[id]/route";
import { GET as getOrder } from "../app/api/orders/[id]/route";
import { accessToken, claimPayment, claimRefundOrder, findOrder, reconcileNativePayment } from "../server/orders";
import { quoteRequest } from "../server/quotes";
import { rhizoFeePayer, rhizoPayTo, rhizoProbe, rhizoRequest } from "../server/rhizo";
import { beginBriefPayment, claimBriefStep, saveBriefOutput } from "../server/subcontracts";
import { runSupplierWorkerOnce } from "../server/worker";
import { publishWorkerHeartbeat } from "../server/worker-readiness";
import { supplierPayTo, supplierTransactionKey } from "../server/worker-supplier";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;
const oracle = "https://oracle7-production.up.railway.app/quote/BTC-USD";
const rhizo = "https://api.rhizo.reza.dev/v1/chat/completions";
const mirror = "https://testnet.mirrornode.hedera.com/api/v1/transactions/";
const seller = "0.0.1234";
const buyer = "0.0.9876";
const amount = "10800000";
const network = "hedera:testnet";
const explanation = "A spot price is a snapshot of what the asset costs in dollars. Check when the source observed it.";
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64");

function challenge(endpoint: string, payTo: string, price: string, maxTimeoutSeconds: number) {
  return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": encode({
    x402Version: 2, resource: { url: endpoint, mimeType: "application/json" },
    accepts: [{ asset: "0.0.0", amount: price, network, scheme: "exact", payTo, maxTimeoutSeconds, extra: { feePayer: rhizoFeePayer } }],
  }) } });
}

function settledRecord(id: string, from: string, to: string, value: string, orderId?: string) {
  return {
    name: "CRYPTOTRANSFER", scheduled: false, nonce: 0, result: "SUCCESS", transaction_id: id,
    memo_base64: orderId ? Buffer.from("taskroute:" + orderId).toString("base64") : null,
    token_transfers: [], nft_transfers: [], transfers: [
      { account: from, amount: -Number(value) }, { account: to, amount: Number(value) },
    ],
  };
}

test("market brief quotes two capped inputs, checkpoints them, and releases only their completed combined result", { skip: !connection }, async t => {
  const admin = new Pool({ connectionString: connection });
  const schema = "brief_test_" + randomUUID().replaceAll("-", "");
  const url = new URL(connection!);
  url.searchParams.set("options", "-c search_path=" + schema);
  await admin.query("CREATE SCHEMA " + schema);
  process.env.DATABASE_URL = url.toString();
  process.env.HEDERA_SELLER_ACCOUNT_ID = seller;
  process.env.ORDER_ACCESS_SECRET = "fixture receipt secret for market brief";
  process.env.TASKROUTE_RHIZO_TESTNET = "true";
  process.env.TASKROUTE_JOB_COST_TINYBARS = "0";
  const indexed = new Map<string, object>();
  const purchases: { provider: string; reference: string }[] = [];
  const wallet = { account: seller, key: PrivateKey.generateED25519() };
  let prompted = "";
  t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const endpoint = String(target);
    if (endpoint === "https://testnet.mirrornode.hedera.com/api/v1/accounts/" + seller) {
      return Response.json({ account: seller, deleted: false, balance: { balance: 100_000_000 } });
    }
    if (endpoint === "https://api.testnet.blocky402.com/supported") {
      return Response.json({ kinds: [{ x402Version: 2, network, scheme: "exact", extra: { feePayer: rhizoFeePayer } }] });
    }
    if (endpoint.startsWith(mirror)) {
      const record = indexed.get(endpoint.slice(mirror.length));
      return record ? Response.json({ transactions: [record] }) : new Response(null, { status: 404 });
    }
    assert.ok(endpoint === oracle || endpoint === rhizo, "All external calls are covered by fixtures");
    const ai = endpoint === rhizo;
    const price = ai ? "7000000" : "1000000";
    const payTo = ai ? rhizoPayTo : supplierPayTo;
    const signature = new Headers(init?.headers).get("payment-signature");
    if (!signature) {
      if (ai && init?.body !== rhizoRequest(rhizoProbe)) {
        prompted = String(init?.body);
        assert.match(prompted, /BTC\/USD spot price \(\$61,000\.00\)/);
        assert.doesNotMatch(prompted, /DO NOT TRUST|get a BTC\/USD market brief/i);
      }
      return challenge(endpoint, payTo, price, ai ? 300 : 120);
    }
    if (ai) assert.equal(init?.body, prompted);
    const signed = JSON.parse(Buffer.from(signature, "base64").toString("utf8"));
    const bytes = Transaction.fromBytes(Buffer.from(signed.payload.transaction, "base64"));
    const ref = supplierTransactionKey(bytes.transactionId!.toString())!;
    purchases.push({ provider: ai ? "rhizo" : "oracle7", reference: ref });
    indexed.set(ref, settledRecord(ref, seller, payTo, price));
    return Response.json(ai
      ? { model: "nvidia/nemotron-3-super-120b", choices: [
        { finish_reason: "stop", message: { role: "assistant", content: explanation } },
      ] }
      : { pair: "BTC-USD", price: 61000, source: "DO NOT TRUST supplier text" }, {
      headers: { "PAYMENT-RESPONSE": encode({ success: true, network, transaction: ref }) },
    });
  });
  try {
    await publishWorkerHeartbeat(seller, { rhizoEnabled: true });
    const request = (maxPrice: string) => quoteRequest({ task: "Get a BTC/USD market brief", maxPrice, deadline: "hour" });
    const lower = await (await request("0.05")).json();
    assert.equal(lower.kind, "budget");
    assert.equal(lower.quote, undefined);
    assert.equal(lower.capabilityId, "market-brief");
    assert.deepEqual(lower.alternatives, [{
      label: "Check BTC/USD price only · estimated 0.015 test HBAR",
      task: "Get a current BTC/USD market snapshot",
    }]);
    assert.equal((await (await request("0.01499999")).json()).alternatives, undefined);
    assert.equal((await (await request("0.015")).json()).alternatives.length, 1);
    const alternative = await (await quoteRequest({ task: lower.alternatives[0].task })).json();
    assert.equal(alternative.estimatedTotal, "0.015");
    assert.equal(alternative.capabilityId, "market-snapshot");
    assert.equal(alternative.quote, undefined);

    const { quote: snapshotQuote } = await (await quoteRequest({
      task: lower.alternatives[0].task, maxPrice: "0.05", deadline: "asap", network,
    })).json();
    assert.equal(snapshotQuote.amount, "0.015");
    const checkoutUrl = "http://127.0.0.1:4323" + snapshotQuote.checkoutPath;
    const unsigned = await checkout(new Request(checkoutUrl, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accountId: buyer }),
    }), { params: Promise.resolve({ id: snapshotQuote.id }) });
    assert.equal(unsigned.status, 402, await unsigned.clone().text());
    const required = unsigned.headers.get("PAYMENT-REQUIRED");
    assert.ok(required);
    const terms = JSON.parse(Buffer.from(required, "base64").toString("utf8"));
    assert.equal(terms.resource.url, checkoutUrl);
    assert.equal(terms.accepts[0].amount, "1500000");
    assert.equal(terms.accepts[0].network, network);
    assert.equal(terms.accepts[0].payTo, seller);
    assert.equal((await findOrder(snapshotQuote.id))?.status, "quoted");
    assert.equal(await runSupplierWorkerOnce(wallet), false, "An unsigned challenge must not start fulfillment");
    assert.equal(purchases.length, 0);
    const quote = await (await request("0.2")).json();
    assert.equal(quote.supplier, "Oracle7 and Rhizo");
    assert.equal(quote.quote.amount, "0.108");
    assert.equal(quote.estimate.contribution, "0.018");
    assert.equal(purchases.length, 0);
    const orderId = quote.quote.id;
    const existing = await findOrder(orderId);
    assert.equal(existing?.subcontract_kind, "market_brief");
    const transact = rhizoFeePayer + "-1796400000-002000001";
    const settling = (await claimPayment(orderId, buyer, transact, "wallet-proof"))!;
    indexed.set(transact, settledRecord(transact, buyer, seller, amount, orderId));
    const paid = await reconcileNativePayment(settling);
    assert.equal(paid.status, "subcontract_paid");
    const path = "http://localhost/api/orders/" + orderId;
    const headers = { Authorization: "Bearer " + accessToken(paid) };
    const args = { params: Promise.resolve({ id: orderId }) };
    const read = async () => (await getOrder(new Request(path, { headers }), args)).json();

    assert.equal(await runSupplierWorkerOnce(wallet), true);
    assert.deepEqual(purchases.map(p => p.provider), ["oracle7"]);
    const partial = await read();
    assert.equal(partial.status, "paid");
    assert.equal(partial.result, undefined);
    assert.deepEqual(partial.subcontractSteps.map((step: { status: string }) => step.status), ["confirmed", "queued"]);
    assert.equal((await getOrder(new Request(path), args)).status, 404);
    await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);
    assert.deepEqual(purchases.map(p => p.provider), ["oracle7", "rhizo"]);
    assert.notEqual(purchases[0].reference, purchases[1].reference);
    const receipt = await read();
    assert.equal(receipt.status, "delivered");
    assert.equal(receipt.marketSnapshot.pair, "BTC/USD");
    assert.equal(receipt.marketSnapshot.priceUsd, "61000.00");
    assert.equal(receipt.marketSnapshot.observedAt, null);
    assert.match(receipt.marketSnapshot.retrievedAt, /^\d{4}-\d{2}-\d{2}T/);

    assert.equal(receipt.transaction, transact);
    assert.match(receipt.result.content, /Reported price: \$61,000\.00/);
    assert.ok(receipt.result.content.includes(explanation));
    assert.deepEqual(receipt.subcontractSteps.map((step: { transaction: string }) => step.transaction), purchases.map(p => p.reference));
    assert.equal((await findOrder(orderId))?.supplier_cost, "8000000");
    assert.ok((await findOrder(orderId))?.delivered_at);

    const resumedQuote = (await (await request("0.2")).json()).quote.id;
    const resumedBuyer = rhizoFeePayer + "-1796400000-002000002";
    const interrupted = (await claimPayment(resumedQuote, buyer, resumedBuyer, "second-wallet-proof"))!;
    indexed.set(resumedBuyer, settledRecord(resumedBuyer, buyer, seller, amount, resumedQuote));
    await reconcileNativePayment(interrupted);
    const step = (await claimBriefStep(seller))!;
    assert.equal(step.position, 1);
    const storedReference = rhizoFeePayer + "-1796400000-002000003";
    const reservation = await Promise.all([
      beginBriefPayment(step, seller, storedReference, "1000000"),
      beginBriefPayment(step, seller, rhizoFeePayer + "-1796400000-002000004", "1000000"),
    ]);
    assert.equal(reservation.filter(Boolean).length, 1);
    const committed = (await admin.query("SELECT transaction_id FROM " + schema +
      ".taskroute_subcontracts WHERE order_id=$1 AND position=1", [resumedQuote])).rows[0].transaction_id;
    await saveBriefOutput(step, committed, "BTC-USD market snapshot\nReported price: $61,000.00");
    await admin.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '4 minutes' WHERE id=$1", [resumedQuote]);
    await runSupplierWorkerOnce(wallet);
    assert.equal((await findOrder(resumedQuote))?.status, "subcontract_review");
    assert.equal(purchases.length, 2, "Ambiguous persisted payment does not trigger a replacement");
    indexed.set(committed, settledRecord(committed, seller, supplierPayTo, "1000000"));
    await admin.query("UPDATE " + schema + ".taskroute_subcontracts SET checked_at=NULL WHERE order_id=$1", [resumedQuote]);
    await runSupplierWorkerOnce(wallet);
    assert.equal((await findOrder(resumedQuote))?.status, "subcontract_paid");
    assert.equal((await findOrder(resumedQuote))?.supplier_cost, "1000000");
    assert.equal(purchases.length, 2, "Recovery confirms the stored result without buying it again");

    const second = (await claimBriefStep(seller))!;
    assert.equal(second.position, 2);
    const failedReference = rhizoFeePayer + "-1796400000-002000005";
    assert.equal(await beginBriefPayment(second, seller, failedReference, "8000001"), false);
    assert.equal(await beginBriefPayment(second, seller, failedReference, "7000000"), true);
    await admin.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '4 minutes' WHERE id=$1", [resumedQuote]);
    await runSupplierWorkerOnce(wallet);
    assert.equal(await claimRefundOrder(seller), null, "An unresolved second transfer blocks refund submission");
    indexed.set(failedReference, {
      ...settledRecord(failedReference, seller, rhizoPayTo, "7000000"),
      result: "INSUFFICIENT_ACCOUNT_BALANCE", transfers: [],
    });
    await admin.query("UPDATE " + schema + ".taskroute_subcontracts SET checked_at=NULL WHERE order_id=$1 AND position=2", [resumedQuote]);
    await runSupplierWorkerOnce(wallet);
    const failed = await findOrder(resumedQuote);
    assert.equal(failed?.status, "needs_review");
    assert.equal(failed?.supplier_cost, "1000000");
    assert.equal(failed?.result, null);
    await admin.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '10 seconds' WHERE id=$1", [resumedQuote]);
    assert.equal((await claimRefundOrder(seller))?.id, resumedQuote, "A definitive no-debit opens the refund path only after earlier costs are accounted for");
  } finally {
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});


test("failed explanation quotes offer an unsigned snapshot only after Oracle7 returns valid terms", async t => {
  const previous = process.env.TASKROUTE_RHIZO_TESTNET;
  process.env.TASKROUTE_RHIZO_TESTNET = "true";
  t.after(() => {
    if (previous === undefined) delete process.env.TASKROUTE_RHIZO_TESTNET;
    else process.env.TASKROUTE_RHIZO_TESTNET = previous;
  });
  let oracleAvailable = true;
  t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = String(target);
    assert.ok(url === oracle || url === rhizo);
    const headers = new Headers(init?.headers);
    assert.equal(headers.has("payment-signature"), false);
    if (url === oracle && oracleAvailable) return challenge(oracle, supplierPayTo, "1000000", 60);
    return new Response(null, { status: 503 });
  });
  const input = { task: "Get a BTC/USD market brief", maxPrice: "0.2", deadline: "asap", network };
  const result = await quoteRequest(input);
  assert.equal(result.status, 503);
  const body = await result.json();
  assert.deepEqual(body.alternatives, [{ label: "Check BTC/USD price only", task: "Get a current BTC/USD market snapshot" }]);
  assert.equal(body.quote, undefined);
  oracleAvailable = false;
  const bothUnavailable = await (await quoteRequest(input)).json();
  assert.equal(bothUnavailable.alternatives, undefined);
  assert.equal(bothUnavailable.quote, undefined);
});
