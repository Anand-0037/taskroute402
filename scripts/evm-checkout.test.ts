import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { test } from "node:test";
import { Wallet } from "ethers";
import { Pool } from "pg";
import { evmChain, evmIntentMessage, evmPaymentData } from "../lib/evm-checkout";
import { ensureMetaMaskPaymentBalance } from "../lib/metamask";
import { parseOrderReceipt } from "../lib/wallet-receipt";
import { GET as getOrder } from "../app/api/orders/[id]/route";
import { evmReceiptMessage, verifyEvmReceiptProof, inspectEvmDeposits, recoverEvmDeposit, evmCheckout, evmPaymentTerms, validEvmPreparation } from "../server/evm-checkout";
import { claimRefundOrder, claimPayment, rejectUnsubmittedNative, findEvmIntent, issueQuote, reserveCheckout, treasuryCanQuote } from "../server/orders";
import { publishWorkerHeartbeat, retireWorkerHeartbeat } from "../server/worker-readiness";

const secret = "1".repeat(64);
const proof = createHash("sha256").update(secret).digest("hex");
const wallet = Wallet.createRandom();
const from = wallet.address.toLowerCase();
const otherAddress = "0x" + "4".repeat(40);
const amount = "2000000";
const seller = "0.0.1234";
const buyer = "0.0.9876";
const numericSender = "0x" + (9876).toString(16).padStart(40, "0");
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

test("wallet receipt recovery requires a fresh signature bound to the original order and origin", async () => {
  const wallet = Wallet.createRandom();
  const other = Wallet.createRandom();
  const origin = "https://taskroute402.0xpay.fun";
  const order = "f76a6ea5-1750-4b07-8f08-b0a9ea7e8c29";
  const transaction = "0.0.111-1796400000-000000001";
  const now = Date.now();
  const issued = new Date(now).toISOString();
  const signature = await wallet.signMessage(evmReceiptMessage(origin, order, transaction, issued));
  assert.equal(verifyEvmReceiptProof(wallet.address, origin, order, transaction, issued, signature, now), true);
  assert.equal(verifyEvmReceiptProof(other.address, origin, order, transaction, issued, signature, now), false);
  assert.equal(verifyEvmReceiptProof(wallet.address, origin, order, transaction + "1", issued, signature, now), false);
  assert.equal(verifyEvmReceiptProof(wallet.address, origin, order, transaction, issued, signature, now + 300_000), false);
});

test("MetaMask preflight includes estimated gas in the balance needed for the exact payment", async () => {
  const value = 20_000_000_000_000_000n;
  const gasPrice = 10_000_000_000n;
  const gasLimit = 22_000n;
  const payment = { from, to, value: "0x" + value.toString(16), data: "0x1234" };
  const needed = value + gasLimit * gasPrice;
  const methods: string[] = [];
  let balance = value;
  const provider = { async request({ method, params }: { method: string; params?: unknown[] }) {
    methods.push(method);
    if (method === "eth_getBalance") return "0x" + balance.toString(16);
    if (method === "eth_gasPrice") return "0x" + gasPrice.toString(16);
    assert.equal(method, "eth_estimateGas");
    assert.deepEqual(params, [payment]);
    return "0x" + gasLimit.toString(16);
  } };
  await assert.rejects(ensureMetaMaskPaymentBalance(provider, payment), /need at least 0.02021000 test HBAR/);
  assert.ok(!methods.includes("eth_estimateGas"));
  balance = needed - 1n;
  await assert.rejects(ensureMetaMaskPaymentBalance(provider, payment), /need at least 0.02022000 test HBAR/);
  balance = needed;
  assert.deepEqual(await ensureMetaMaskPaymentBalance(provider, payment), { fee: "0.00022", total: "0.02022" });
  assert.deepEqual([...new Set(methods)], ["eth_getBalance", "eth_gasPrice", "eth_estimateGas"]);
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

  const payments = new Map<string, { order: string; timestamp: string; from: string; reverted?: boolean; sellerCredited?: boolean }>();
  const transaction = (timestamp: string) => "0.0.7890-" + timestamp.replace(".", "-");
  let balance = 50_000_000;
  let buyerBalance = 30_000_000;
  let debitedBuyer = buyer;
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    assert.ok(url.startsWith(mirrorOrigin));
    const api = new URL(url);
    const path = api.pathname.replace("/api/v1", "");
    if (path === "/accounts/" + seller) return Response.json({ account: seller, deleted: false, evm_address: to, balance: { balance } });
    if (path === "/accounts/" + from || path === "/accounts/" + numericSender) {
      return Response.json({ account: buyer, deleted: false, evm_address: from, balance: { balance: buyerBalance } });
    }
    if (path === "/accounts/" + otherAddress) return Response.json({ account: "0.0.4444", deleted: false });
    if (path.startsWith("/contracts/results/")) {
      const lookup = path.split("/").at(-1)!;
      const hash = payments.has(lookup) ? lookup : [...payments].find(([, entry]) => transaction(entry.timestamp) === lookup)?.[0];
      const payment = hash && payments.get(hash);
      if (!payment) return new Response(null, { status: 404 });
      return Response.json({
        hash, result: payment.reverted ? "CONTRACT_REVERT_EXECUTED" : "SUCCESS", status: payment.reverted ? "0x0" : "0x1",
        child: false, chain_id: evmChain, amount: Number(amount),
        function_parameters: evmPaymentData(payment.order, proof), from: payment.from, to, timestamp: payment.timestamp,
      });
    }
    if (path === "/transactions" && api.searchParams.get("account.id") === seller) {
      assert.equal(api.searchParams.get("type"), "credit");
      return Response.json({ links: { next: null }, transactions: Array.from(payments.values(), entry => ({
        name: "ETHEREUMTRANSACTION", result: "SUCCESS", nonce: 0, consensus_timestamp: entry.timestamp,
        transaction_id: transaction(entry.timestamp), transfers: [{ account: seller, amount: Number(amount) }],
      })) });
    }
    if (path === "/transactions") {
      const timestamp = api.searchParams.get("timestamp")!;
      const payment = [...payments.values()].find(entry => entry.timestamp === timestamp);
      return Response.json({ transactions: [{
        name: "ETHEREUMTRANSACTION", result: payment?.reverted ? "CONTRACT_REVERT_EXECUTED" : "SUCCESS",
        nonce: 0, consensus_timestamp: timestamp, transaction_id: transaction(timestamp), transfers: [
          ...(!payment?.reverted || payment.sellerCredited ? [{ account: seller, amount: Number(amount) }] : []),
          { account: debitedBuyer, amount: payment?.reverted ? -100 : -Number(amount) - 100 },
        ],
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
    assert.equal((await evmPaymentTerms(first.id)).status, 503);
    await publishWorkerHeartbeat(seller);
    const contested = await createQuote();
    const [nativeWon, evmWon] = await Promise.all([
      reserveCheckout(contested, "native"), reserveCheckout(contested, "evm", { buyer: from, proof }),
    ]);
    assert.notEqual(nativeWon, evmWon, "Exactly one payment rail can reserve the same quote.");
    assert.equal((await findEvmIntent(contested.id))?.treasury_method, nativeWon ? "native" : "evm");
    // Expire this isolated fixture's lease without deleting its recovery evidence.
    await admin.query("UPDATE " + schema + ".taskroute_orders SET treasury_hold_until=now()-interval '1 second', " +
      "evm_prepared_at=CASE WHEN treasury_method='evm' THEN now()-interval '11 minutes' END WHERE id=$1", [contested.id]);
    const terms = await evmPaymentTerms(first.id);
    assert.equal(terms.status, 200);
    assert.deepEqual(await terms.json(), { to, value: "0x" + (BigInt(amount) * 10_000_000_000n).toString(16) });
    assert.equal((await findEvmIntent(first.id))?.treasury_hold_until, null);
    buyerBalance = 0;
    assert.equal((await call(first.id, firstIntent)).status, 409);
    buyerBalance = 30_000_000;
    const prepared = await call(first.id, firstIntent);
    assert.equal(prepared.status, 200);
    const lease = await prepared.json();
    assert.ok(Date.parse(lease.expiresAt) < first.deadline_at.getTime());
    const expected = await admin.query("SELECT LEAST(expires_at,evm_prepared_at+interval '2 minutes') AS expires " +
      "FROM " + schema + ".taskroute_orders WHERE id=$1", [first.id]);
    assert.equal(lease.expiresAt, expected.rows[0].expires.toISOString());
    const resumedPreparation = await call(first.id, firstIntent);
    const resumedLease = await resumedPreparation.json();
    assert.equal(resumedPreparation.status, 200, JSON.stringify(resumedLease));
    assert.equal(resumedLease.expiresAt, lease.expiresAt);
    assert.equal(await rejectUnsubmittedNative(first, "Native rejection must not affect a prepared MetaMask order."), false);
    assert.equal(await claimPayment(first.id, buyer, "0.0.7777-1796400000-000000077", "native-fixture"), null);
    assert.equal((await findEvmIntent(first.id))?.evm_buyer, from);
    assert.equal((await call(second.id, await preparation(second.id))).status, 409);
    assert.equal((await call(first.id, { hash: primary, secret })).status, 425);

    const now = futureSeconds(Date.now() + 100);
    payments.set(wrongWallet, { order: first.id, timestamp: now, from: otherAddress });
    assert.equal((await call(first.id, { hash: wrongWallet, secret })).status, 422);

    const rejectedHash = "0x" + "e".repeat(64);
    const rejection = { order: first.id, timestamp: futureSeconds(Date.now() + 1_000), from: numericSender, reverted: true };
    payments.set(rejectedHash, { ...rejection, sellerCredited: true });
    const inconsistent = await call(first.id, { hash: rejectedHash, secret });
    assert.equal(inconsistent.status, 422);
    assert.equal((await inconsistent.json()).paymentState, undefined);
    payments.set(rejectedHash, rejection);
    const failed = await call(first.id, { hash: rejectedHash, secret });
    assert.equal(failed.status, 422);
    assert.equal((await failed.json()).paymentState, "failed-no-transfer");
    assert.equal((await findEvmIntent(first.id))?.treasury_hold_until?.toISOString(), lease.expiresAt);
    assert.equal((await call(first.id, { hash: primary, secret })).status, 425, "A distinct transfer still reconciles normally.");

    // The worker going offline must not block recording funds already transferred.
    await retireWorkerHeartbeat(seller);
    const timely = await admin.query("UPDATE " + schema + ".taskroute_orders SET evm_prepared_at=now()-interval '3 minutes', " +
      "treasury_hold_until=now()-interval '1 second' WHERE id=$1 " +
      "RETURNING EXTRACT(EPOCH FROM now()-interval '1 minute')::numeric(20,9)::text AS consensus", [first.id]);
    // Consensus was during the hold even though Mirror Node did not index it until after expiry.
    payments.set(primary, { order: first.id, timestamp: timely.rows[0].consensus, from: numericSender });
    debitedBuyer = "0.0.4444";
    assert.equal((await call(first.id, { hash: primary, secret })).status, 422);
    debitedBuyer = buyer;
    const depositId = transaction(timely.rows[0].consensus);
    const deposits = await inspectEvmDeposits(seller, "2026-12-05T00:00:00Z", "2026-12-06T00:00:00Z");
    assert.ok(deposits.deposits.some(entry => entry.transaction === depositId && entry.amountTinybars === amount));
    await assert.rejects(recoverEvmDeposit(seller, wrongWallet), /prepared wallet/);
    const recovered = await recoverEvmDeposit(seller, depositId);
    assert.deepEqual(recovered, { kind: "order", orderId: first.id, transaction: depositId, status: "paid" });
    assert.deepEqual(await recoverEvmDeposit(seller, primary), recovered);
    assert.ok(!("accessToken" in recovered));
    // Recover the private receipt without the browser's original payment secret.
    const origin = "https://taskroute402.0xpay.fun";
    const directory = await mkdtemp(resolve(tmpdir(), "taskroute-evm-receipt-test-"));
    const privateDirectory = resolve(directory, ".local");
    const privateReceipt = resolve(privateDirectory, "order-" + first.id + ".json");
    const receiptScript = resolve("scripts/export-order-receipt.ts");
    const require = createRequire(receiptScript);
    const run = promisify(execFile);
    const operator = (...args: string[]) => run(process.execPath, ["--import", require.resolve("tsx"), receiptScript, ...args],
      { env: { ...process.env, TASKROUTE_ORIGIN: origin }, cwd: directory, timeout: 12_000 });
    try {
      const prompt = JSON.parse((await operator("--evm-message", first.id)).stdout);
      assert.match(prompt.message, /This signature does not move funds/);
      assert.ok(prompt.message.includes(depositId));
      assert.ok(!("accessToken" in prompt));
      const wrongProof = await Wallet.createRandom().signMessage(prompt.message);
      await assert.rejects(operator("--evm-proof", first.id, prompt.issuedAt, wrongProof), { stderr: /original prepared MetaMask wallet/ });
      await assert.rejects(stat(privateReceipt), { code: "ENOENT" });
      const buyerProof = await wallet.signMessage(prompt.message);
      const exported = await operator("--evm-proof", first.id, prompt.issuedAt, buyerProof);
      assert.equal((await stat(privateReceipt)).mode & 0o777, 0o600);
      const parsed = parseOrderReceipt(await readFile(privateReceipt, "utf8"), origin);
      assert.ok(parsed);
      assert.equal(parsed.orderId, first.id);
      assert.ok(!exported.stdout.includes(parsed.accessToken));
      const endpoint = origin + "/api/orders/" + first.id;
      const params = { params: Promise.resolve({ id: first.id }) };
      assert.equal((await getOrder(new Request(endpoint), params)).status, 404);
      const opened = await getOrder(new Request(endpoint, { headers: { Authorization: "Bearer " + parsed.accessToken } }), params);
      assert.equal(opened.status, 200);
      assert.equal((await opened.json()).transaction, depositId);
    } finally {
      await unlink(privateReceipt).catch(() => undefined);
      await rmdir(privateDirectory).catch(() => undefined);
      await rmdir(directory);
    }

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
    const expired = await admin.query("UPDATE " + schema + ".taskroute_orders SET treasury_hold_until=now()-interval '1 second' WHERE id=$1 " +
      "RETURNING EXTRACT(EPOCH FROM now())::numeric(20,9)::text AS consensus", [second.id]);
    payments.set(late, { order: second.id, timestamp: expired.rows[0].consensus, from });
    const indexedLate = await recoverEvmDeposit(seller, late);
    assert.equal(indexedLate.kind, "order");
    assert.equal(indexedLate.status, "needs_review");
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
