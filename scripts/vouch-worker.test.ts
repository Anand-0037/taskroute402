import { confirmFixturePayment } from "./order-fixture";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PrivateKey, Transaction } from "@x402/hedera";
import { Pool } from "pg";
import { claimPayment, findOrder, issueQuote } from "../server/orders";
import { planMarketTask } from "../server/market-task";
import { runSupplierWorkerOnce } from "../server/worker";
import { supplierTransactionKey } from "../server/worker-supplier";
import { vouchAsset, vouchRecipient } from "../server/vouch";

const databaseUrl = process.env.TASKROUTE_TEST_DATABASE_URL;
test("the pinned Vouch route sends one fixture request and holds an unknown payment", { skip: !databaseUrl }, async context => {
  const db = new Pool({ connectionString: databaseUrl });
  const schema = "vouch_test_" + randomUUID().replaceAll("-", "");
  await db.query("CREATE SCHEMA " + schema);
  const isolated = new URL(databaseUrl!);
  isolated.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = isolated.toString();
  const seller = "0.0.1234";
  const buyer = "0.0.4321";
  const feePayer = "0.0.7162784";
  const endpoint = "https://usevouch.fly.dev/v1/price?pair=BTC-USD";
  let signedRequests = 0;
  let supplierTransaction = "";
  let supplierGoesSilent = false;
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64");
  context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = String(target);
    if (url.endsWith("/network/exchangerate")) {
      return Response.json({ current_rate: { hbar_equivalent: 100, cent_equivalent: 10,
        expiration_time: Math.ceil(Date.now() / 1000) + 120 } });
    }
    if (url.endsWith("/tokens?token.id=" + vouchAsset)) {
      return Response.json({ tokens: [{ token_id: vouchAsset, balance: 10_000 }] });
    }
    if (supplierTransaction && url.endsWith("/transactions/" + supplierTransaction)) {
      return supplierGoesSilent ? new Response(null, { status: 404 }) :
        Response.json({ transactions: [{ transaction_id: supplierTransaction, name: "CRYPTOTRANSFER", result: "SUCCESS",
          token_transfers: [{ token_id: vouchAsset, account: seller, amount: -4000 },
            { token_id: vouchAsset, account: vouchRecipient, amount: 4000 }] }] });
    }
    assert.equal(url, endpoint, "The worker may not switch routes");
    const signature = new Headers(init?.headers).get("payment-signature");
    if (!signature) return new Response(null, { status: 402, headers: { "payment-required": encode({
      x402Version: 2, resource: { url: endpoint.split("?")[0], mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "hedera:testnet", asset: vouchAsset, amount: "4000",
        payTo: vouchRecipient, maxTimeoutSeconds: 300, extra: { feePayer } }],
    }) } });
    signedRequests++;
    const payload = JSON.parse(Buffer.from(signature, "base64").toString("utf8"));
    const tx = Transaction.fromBytes(Buffer.from(payload.payload.transaction, "base64"));
    supplierTransaction = supplierTransactionKey(tx.transactionId?.toString() ?? "") ?? "";
    assert.ok(supplierTransaction);
    if (supplierGoesSilent) throw Error("Fixture provider lost its response");
    return Response.json({ pair: "BTC-USD", price: 50334.67, status: "AGREED", timestamp: new Date().toISOString(),
      sources: [{ source: "one", outlier: false }, { source: "two", outlier: false }] }, {
      headers: { "payment-response": encode({ success: true, network: "hedera:testnet", transaction: supplierTransaction }) },
    });
  });
  async function paidOrder(sequence: number) {
    const task = "Tell me if the current BTC/USD price is above $50,000";
    const row = await issueQuote({ task, pair: "BTC-USD", marketPlan: planMarketTask(task) ?? undefined,
      amount: "600000000", supplierBudget: "500000000", payTo: seller, feePayer, supplierProvider: "vouch",
      supplierOfferAtomic: "4000", deadlineAt: new Date(Date.now() + 150_000), expiresAt: new Date(Date.now() + 60_000),
    });
    const reference = feePayer + "-1796450100-" + String(sequence).padStart(9, "0");
    await claimPayment(row.id, buyer, reference, "simulated-buyer-proof");
    await confirmFixturePayment(row.id, reference);
    return row.id;
  }
  try {
    const wallet = { account: seller, key: PrivateKey.generateED25519() };
    const delivered = await paidOrder(1);
    const claims = await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);
    assert.equal(claims.filter(Boolean).length, 1);
    const output = await findOrder(delivered);
    assert.equal(output?.status, "delivered");
    assert.equal(output?.supplier_cost, "440000000");
    assert.equal(output?.supplier_spend_atomic, "4000");
    assert.match(output?.result?.content ?? "", /Aggregated:/);
    assert.match(output?.result?.content ?? "", /Threshold check: Met/);
    assert.equal(signedRequests, 1);

    supplierGoesSilent = true;
    const unresolved = await paidOrder(2);
    assert.equal(await runSupplierWorkerOnce(wallet), true);
    const held = await findOrder(unresolved);
    assert.equal(held?.status, "needs_review");
    assert.ok(held?.supplier_tx);
    assert.equal(held?.supplier_cost, "0");
    assert.equal(await runSupplierWorkerOnce(wallet), false);
    assert.equal(signedRequests, 2);
  } finally {
    await db.query("DROP SCHEMA " + schema + " CASCADE");
    await db.end();
  }
});
