import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { CheckoutPaused, checkoutIntakePaused, claimPayment, database, issueQuote, readCheckoutControl,
  reserveCheckout, setCheckoutPaused } from "../server/orders";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;
const sellerNumber = randomInt(10_000_000_000, 90_000_000_000);
const seller = "0.0." + sellerNumber;
const otherSeller = "0.0." + (sellerNumber + 1);
const evmIntent = { buyer: "0x" + "1".repeat(40), proof: "a".repeat(64) };

test("a seller pause serializes against new reservations and preserves recorded work", { skip: !connection }, async t => {
  const admin = new Pool({ connectionString: connection });
  const schema = "checkout_intake_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(connection!);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const oldDatabase = process.env.DATABASE_URL;
  const oldCost = process.env.TASKROUTE_JOB_COST_TINYBARS;
  process.env.DATABASE_URL = scoped.toString();
  process.env.TASKROUTE_JOB_COST_TINYBARS = "0";

  let onBalance: (() => Promise<void>) | undefined;
  const mock = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    assert.equal(String(input), "https://testnet.mirrornode.hedera.com/api/v1/accounts/" + seller);
    await onBalance?.();
    return Response.json({ account: seller, deleted: false, balance: { balance: 100_000_000 } });
  });

  try {
    assert.equal(await checkoutIntakePaused(seller), false);
    assert.deepEqual(await readCheckoutControl(seller), {
      paused: false, changedAt: null, openQuotes: 0, preparedPayments: 0, settlingPayments: 0,
      paidOrFulfilling: 0, inReview: 0, refundsPending: 0, unmatchedPayments: 0,
    });
    await assert.rejects(setCheckoutPaused("0.0.0", true), /numeric Hedera testnet seller/);

    const args = { task: "Get a BTC/USD market snapshot", pair: "BTC-USD", amount: "2000000",
      supplierBudget: "1000000", payTo: seller, feePayer: "0.0.7162784",
      deadlineAt: new Date(Date.now() + 300_000), expiresAt: new Date(Date.now() + 120_000) };
    const prepared = await issueQuote(args);
    const settling = await issueQuote(args);
    const fresh = await issueQuote(args);
    const paid = await issueQuote(args);
    const review = await issueQuote(args);
    const refunded = await issueQuote(args);
    assert.equal(await reserveCheckout(prepared, "evm", evmIntent), true);
    assert.equal(await reserveCheckout(settling, "native"), true);

    onBalance = async () => { await setCheckoutPaused(seller, true); };
    await assert.rejects(reserveCheckout(fresh, "native"), CheckoutPaused);
    onBalance = undefined;
    assert.equal(await checkoutIntakePaused(seller), true);
    assert.equal(await checkoutIntakePaused(otherSeller), false);
    await assert.rejects(issueQuote(args), CheckoutPaused);
    assert.ok(await issueQuote({ ...args, payTo: otherSeller }));

    const requestsBeforePausedChecks = mock.mock.callCount();
    await assert.rejects(reserveCheckout(fresh, "evm", evmIntent), CheckoutPaused);
    await assert.rejects(reserveCheckout(prepared, "evm", { ...evmIntent, proof: "b".repeat(64) }), CheckoutPaused);
    assert.equal(await reserveCheckout(prepared, "evm", evmIntent), true, "An exact prepared intent may resume.");
    assert.equal(mock.mock.callCount(), requestsBeforePausedChecks, "Paused intake must not fetch a buyer or seller balance.");

    const payment = await claimPayment(settling.id, "0.0.101", "native-fixture-transfer", "native-fixture-fingerprint");
    assert.equal(payment?.status, "settling");
    const db = await database();
    await db.query("UPDATE taskroute_orders SET status='subcontract_fulfilling',settlement_verified=true WHERE id=$1", [paid.id]);
    await db.query("UPDATE taskroute_orders SET status='needs_review',settlement_verified=true WHERE id=$1", [review.id]);
    await db.query("UPDATE taskroute_orders SET status='refund_pending',settlement_verified=true WHERE id=$1", [refunded.id]);
    await db.query(
      "INSERT INTO taskroute_evm_unmatched (transaction_id,evm_hash,order_id,seller,buyer,amount,consensus_at) VALUES ($1,$2,$3,$4,$5,1,$6)",
      ["fixture-extra-transfer", "fixture-extra-hash", prepared.id, seller, "0.0.101", "1.0"],
    );

    const report = await readCheckoutControl(seller);
    assert.ok(report.changedAt);
    assert.deepEqual(report, {
      paused: true, changedAt: report.changedAt, openQuotes: 1, preparedPayments: 1, settlingPayments: 1,
      paidOrFulfilling: 1, inReview: 1, refundsPending: 1, unmatchedPayments: 1,
    });
    assert.deepEqual(await setCheckoutPaused(seller, true), { paused: true, changedAt: report.changedAt });
    const resumed = await setCheckoutPaused(seller, false);
    assert.equal(resumed.paused, false);
    assert.notEqual(resumed.changedAt, report.changedAt);
    assert.ok(await issueQuote(args));
  } finally {
    if (oldDatabase === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = oldDatabase;
    if (oldCost === undefined) delete process.env.TASKROUTE_JOB_COST_TINYBARS; else process.env.TASKROUTE_JOB_COST_TINYBARS = oldCost;
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
