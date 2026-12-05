import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PrivateKey, Transaction } from "@x402/hedera";
import { Pool } from "pg";
import { GET as readOrder } from "../app/api/orders/[id]/route";
import { accessToken, claimPayment, findOrder, issueQuote } from "../server/orders";
import { runSupplierWorkerOnce } from "../server/worker";
import { supplierPayTo, supplierTransactionKey } from "../server/worker-supplier";

const databaseUrl = process.env.TASKROUTE_TEST_DATABASE_URL;

test("worker completes a settled order after checkout disconnects, with one signed supplier request", { skip: !databaseUrl }, async (context) => {
  const database = new Pool({ connectionString: databaseUrl });
  const schema = "settlement_test_" + randomUUID().replaceAll("-", "");
  await database.query("CREATE SCHEMA " + schema);
  const databaseInTest = new URL(databaseUrl!);
  databaseInTest.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = databaseInTest.toString();
  process.env.ORDER_ACCESS_SECRET = "local settlement test receipt secret";
  const seller = "0.0.1234";
  const buyer = "0.0.4321";
  const feePayer = "0.0.7162784";
  const quote = {
    task: "Get a current ETH/USD market snapshot", pair: "ETH-USD", amount: "2000000",
    supplierBudget: "1000000", payTo: seller, feePayer,
    deadlineAt: new Date(Date.now() + 600000), expiresAt: new Date(Date.now() + 120000),
  } as const;
  const offer = await issueQuote(quote);
  const wrongAmountTransaction = feePayer + "-1796400000-000000002";
  const buyerTransaction = feePayer + "-1796400000-000000001";
  await claimPayment(offer.id, buyer, buyerTransaction, "fixture-buyer-signed-payment");
  assert.equal((await findOrder(offer.id))?.status, "settling");
  const oracle = "https://oracle7-production.up.railway.app/quote/ETH-USD";
  const mirror = "https://testnet.mirrornode.hedera.com/api/v1/transactions/";
  const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64");
  const mirrorResult = (id: string, from: string, to: string, amount: number, orderId?: string) => Response.json({
    transactions: [{ transaction_id: id, name: "CRYPTOTRANSFER", result: "SUCCESS", nonce: 0, scheduled: false,
      memo_base64: orderId ? Buffer.from("taskroute:" + orderId).toString("base64") : null,
      token_transfers: [], nft_transfers: [],
      transfers: [{ account: from, amount: -amount }, { account: to, amount }] }],
  });
  let signedSupplierRequests = 0;
  let supplierTransaction = "";
  let buyerReads = 0;
  let wrongAmountReads = 0;
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === mirror + buyerTransaction) {
      buyerReads++;
      return mirrorResult(buyerTransaction, buyer, seller, 2000000, offer.id);
    }
    if (url === mirror + wrongAmountTransaction) {
      wrongAmountReads++;
      return mirrorResult(wrongAmountTransaction, buyer, seller, 1999999);
    }
    if (supplierTransaction && url === mirror + supplierTransaction) {
      return mirrorResult(supplierTransaction, seller, supplierPayTo, 1000000);
    }
    if (url !== oracle) throw Error("External network disabled for the settlement fixture");
    const signature = new Headers(init?.headers).get("payment-signature");
    if (!signature) return new Response(null, { status: 402, headers: { "payment-required": encode({
      x402Version: 2, resource: { url: oracle, mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "1000000",
        payTo: supplierPayTo, maxTimeoutSeconds: 120, extra: { feePayer } }],
    }) } });
    signedSupplierRequests++;
    const signed = JSON.parse(Buffer.from(signature, "base64").toString("utf8"));
    const transaction = Transaction.fromBytes(Buffer.from(signed.payload.transaction, "base64"));
    supplierTransaction = supplierTransactionKey(transaction.transactionId?.toString() ?? "") ?? "";
    return Response.json({ pair: "ETH-USD", price: 1500, source: "Fixture market data" }, {
      headers: { "payment-response": encode({ success: true, network: "hedera:testnet", transaction: supplierTransaction }) },
    });
  });

  try {
    const wallet = { account: seller, key: PrivateKey.generateED25519() };
    const performed = await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);
    assert.equal(performed.filter(Boolean).length, 1, "A worker must recover and execute a buyerless settling order");
    assert.equal(buyerReads, 1);
    assert.equal(signedSupplierRequests, 1);
    const order = (await findOrder(offer.id))!;
    const request = new Request("http://localhost/api/orders/" + offer.id, {
      headers: { Authorization: "Bearer " + accessToken(order) },
    });
    const receipt = await readOrder(request, { params: Promise.resolve({ id: offer.id }) });
    assert.equal(receipt.status, 200);
    const result = await receipt.json();
    assert.equal(result.status, "delivered");
    assert.match(result.result.content, /Reported price: \$1,500\.00/);
    assert.equal(result.transaction, buyerTransaction);
    assert.equal(result.supplierTransaction, supplierTransaction);
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(signedSupplierRequests, 1);
    const underpaid = await issueQuote(quote);
    await claimPayment(underpaid.id, buyer, wrongAmountTransaction, "fixture-underpaid-order");
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(wrongAmountReads, 1, "Back off before rechecking an unverified payment");
    assert.equal((await findOrder(underpaid.id))?.status, "settling");
    assert.equal(signedSupplierRequests, 1, "An underpayment cannot authorize supplier spending");
  } finally {
    await database.query("DROP SCHEMA " + schema + " CASCADE");
    await database.end();
  }
});
