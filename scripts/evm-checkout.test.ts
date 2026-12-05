import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Wallet } from "ethers";
import { Pool } from "pg";
import { evmChain, evmIntentMessage, evmPaymentData } from "../lib/evm-checkout";
import { evmCheckout, validEvmPreparation } from "../server/evm-checkout";
import { claimRefundOrder, findEvmIntent, issueQuote, reserveCheckout, treasuryCanQuote } from "../server/orders";
import { publishWorkerHeartbeat } from "../server/worker-readiness";

const secret = "1".repeat(64);
const proof = createHash("sha256").update(secret).digest("hex");
const wallet = Wallet.createRandom();
const from = wallet.address.toLowerCase();
const amount = "2000000";
const seller = "0.0.1234";
const buyer = "0.0.9876";
const to = "0x" + "2".repeat(40);
const mirrorOrigin = "https://testnet.mirrornode.hedera.com/api/v1";

async function preparation(id: string) {
  const signature = await wallet.signMessage(evmIntentMessage(id, proof, amount));
  return { prepare: true, from, proof, signature };
}

test("MetaMask preparation binds the quote, budget, proof and wallet", async () => {
  const id = randomUUID();
  const payload = await preparation(id);
  assert.deepEqual(validEvmPreparation(id, amount, payload), { buyer: from, proof });
  assert.equal(validEvmPreparation(randomUUID(), amount, payload), null);
  assert.equal(validEvmPreparation(id, "2100000", payload), null);
  assert.equal(validEvmPreparation(id, amount, { ...payload, from: to }), null);
  assert.equal(validEvmPreparation(id, amount, { ...payload, proof: "b".repeat(64) }), null);
  assert.equal(validEvmPreparation(id, amount, { prepare: true }), null);
});

const databaseUrl = process.env.TASKROUTE_TEST_DATABASE_URL;
test("EVM checkout bounds reserve, preserves interrupted payments, and records late and extra deposits", {
  skip: !databaseUrl,
}, async context => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = "evm_test_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  const isolatedUrl = new URL(databaseUrl!);
  isolatedUrl.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = isolatedUrl.toString();
  process.env.HEDERA_SELLER_ACCOUNT_ID = seller;
  process.env.ORDER_ACCESS_SECRET = "fixture-order-access-secret-only-for-test";

  const payments = new Map<string, { order: string; timestamp: string; from: string }>();
  const transaction = (timestamp: string) => "0.0.7890-" + timestamp.replace(".", "-");
  let balance = 50_000_000;
  let buyerBalance = 30_000_000;
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    assert.ok(url.startsWith(mirrorOrigin));
    const api = new URL(url);
    const path = api.pathname.replace("/api/v1", "");
    if (path === "/accounts/" + seller) return Response.json({ account: seller, deleted: false, evm_address: to, balance: { balance } });
    if (path === "/accounts/" + from) return Response.json({ account: buyer, deleted: false, balance: { balance: buyerBalance } });
    if (path.startsWith("/contracts/results/")) {
      const hash = path.split("/").at(-1)!;
      const payment = payments.get(hash);
      if (!payment) return new Response(null, { status: 404 });
      return Response.json({
        hash, result: "SUCCESS", status: "0x1", child: false, chain_id: evmChain, amount: Number(amount),
        function_parameters: evmPaymentData(payment.order, proof), from: payment.from, to, timestamp: payment.timestamp,
      });
    }
    if (path === "/transactions") {
      const timestamp = api.searchParams.get("timestamp")!;
      return Response.json({ transactions: [{
        name: "ETHEREUMTRANSACTION", result: "SUCCESS", nonce: 0, consensus_timestamp: timestamp,
        transaction_id: transaction(timestamp), transfers: [{ account: seller, amount: Number(amount) }],
      }] });
    }
    assert.fail("unexpected Mirror request " + path);
  });

  const dateFromNow = (duration: number) => new Date(Date.now() + duration);
  const createQuote = () => issueQuote({
    task: "Get a current ETH/USD market snapshot", pair: "ETH-USD", amount, supplierBudget: "1000000",
    payTo: seller, feePayer: "0.0.7777", expiresAt: dateFromNow(240_000), deadlineAt: dateFromNow(3_600_000),
  });
  const call = (id: string, payload: unknown) => evmCheckout(new Request("http://localhost/api/checkout/" + id + "/evm", {
    method: "POST", body: JSON.stringify(payload),
  }), id);
  const futureSeconds = (millis: number) => (millis / 1000).toFixed(9);
  const primary = "0x" + "a".repeat(64);
  const duplicate = "0x" + "b".repeat(64);
  const late = "0x" + "c".repeat(64);
  const wrongWallet = "0x" + "d".repeat(64);

  try {
    const first = await createQuote();
    const second = await createQuote();
    const firstIntent = await preparation(first.id);
    assert.equal(await reserveCheckout(first, "evm"), false);
    assert.equal((await call(first.id, firstIntent)).status, 503);
    await publishWorkerHeartbeat(seller);
    buyerBalance = 0;
    assert.equal((await call(first.id, firstIntent)).status, 409);
    buyerBalance = 30_000_000;
    const prepared = await call(first.id, firstIntent);
    assert.equal(prepared.status, 200);
    const lease = await prepared.json();
    assert.ok(Date.parse(lease.expiresAt) < first.deadline_at.getTime());
    assert.ok(Date.parse(lease.expiresAt) <= Date.now() + 120_000);
    assert.equal((await (await call(first.id, firstIntent)).json()).expiresAt, lease.expiresAt);
    assert.equal((await call(second.id, await preparation(second.id))).status, 409);
    assert.equal((await call(first.id, { hash: primary, secret })).status, 425);

    const now = futureSeconds(Date.now() + 100);
    payments.set(wrongWallet, { order: first.id, timestamp: now, from: "0x" + "4".repeat(40) });
    assert.equal((await call(first.id, { hash: wrongWallet, secret })).status, 422);

    // The worker going offline must not block recording funds already transferred.
    await admin.query("UPDATE " + schema + ".taskroute_worker_heartbeats SET observed_at=now()-interval '5 minutes'");
    payments.set(primary, { order: first.id, timestamp: now, from });
    const paid = await call(first.id, { hash: primary, secret });
    assert.equal(paid.status, 200);
    const receipt = await paid.json();
    assert.equal(receipt.status, "paid");
    assert.deepEqual(await (await call(first.id, { hash: primary, secret })).json(), receipt);

    const extraAt = futureSeconds(Date.now() + 500);
    payments.set(duplicate, { order: first.id, timestamp: extraAt, from });
    const repeated = await Promise.all([
      call(first.id, { hash: duplicate, secret }),
      call(first.id, { hash: duplicate, secret }),
    ]);
    for (const extra of repeated) {
      assert.equal(extra.status, 409);
      assert.equal((await extra.json()).kind, "unmatched");
    }
    const records = await admin.query("SELECT * FROM " + schema + ".taskroute_evm_unmatched");
    assert.equal(records.rowCount, 1);
    assert.equal(records.rows[0].amount, amount);
    assert.equal(records.rows[0].transaction_id, transaction(extraAt));
    assert.equal(records.rows[0].refund_tx, null);
    balance = 22_999_999;
    assert.equal(await treasuryCanQuote(seller, amount, "1000000"), false);
    balance = 23_000_000;
    assert.equal(await treasuryCanQuote(seller, amount, "1000000"), true);
    balance = 50_000_000;

    await publishWorkerHeartbeat(seller);
    assert.equal((await call(second.id, await preparation(second.id))).status, 200);
    assert.equal((await findEvmIntent(second.id))?.evm_buyer, from);
    await admin.query("UPDATE " + schema + ".taskroute_orders SET treasury_hold_until=now()-interval '1 second' WHERE id=$1", [second.id]);
    payments.set(late, { order: second.id, timestamp: futureSeconds(Date.now() + 600), from });
    const lateResponse = await call(second.id, { hash: late, secret });
    assert.equal(lateResponse.status, 200);
    assert.equal((await lateResponse.json()).status, "needs_review");
    await admin.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '4 seconds' WHERE id=$1", [second.id]);
    assert.equal((await claimRefundOrder(seller))?.id, second.id);
    assert.equal(await claimRefundOrder(seller), null);
  } finally {
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
