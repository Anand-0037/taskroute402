import { confirmFixturePayment } from "./order-fixture";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { canFundVouchQuote, claimPayment, issueQuote, recentRefundLosses, reserveCheckout, treasuryCanQuote } from "../server/orders";
import { vouchAsset } from "../server/vouch";
import { canAffordOrder, orderReserve } from "../server/treasury";

const price = "2000000";
const supplier = "1000000";
// Advisory locks are scoped to the database, so schemas alone do not isolate concurrent seller fixtures.
const seller = "0.0." + randomInt(10_000_000_000, 99_999_999_999);
const evmIntent = { buyer: "0x" + "2".repeat(40), proof: "a".repeat(64) };

test("requires enough for principal, input, and refund fee and retains a positive contribution", () => {
  assert.equal(orderReserve(price, supplier), 8_000_000n);
  assert.equal(canAffordOrder(8_000_000n, 0n, price, supplier), true);
  assert.equal(canAffordOrder(7_999_999n, 0n, price, supplier), false);
  assert.equal(canAffordOrder(8_000_000n, 1n, price, supplier), false);
  assert.equal(canAffordOrder(50_000_000n, 0n, "1499999", supplier), false);
  assert.equal(canAffordOrder(50_000_000n, 0n, price, supplier, 0n, 500_000n), true);
  assert.equal(canAffordOrder(50_000_000n, 0n, price, supplier, 1n, 500_000n), false);
  assert.equal(canAffordOrder(50_000_000n, 0n, "3500000", "3000000"), false);
  assert.equal(canAffordOrder(50_000_000n, 0n, "3600000", "3000000"), true);
  const previous = process.env.TASKROUTE_JOB_COST_TINYBARS;
  try {
    process.env.TASKROUTE_JOB_COST_TINYBARS = "500001";
    assert.equal(canAffordOrder(50_000_000n, 0n, price, supplier), false);
    assert.equal(orderReserve(price, supplier), 8_500_001n);
  } finally {
    if (previous === undefined) delete process.env.TASKROUTE_JOB_COST_TINYBARS;
    else process.env.TASKROUTE_JOB_COST_TINYBARS = previous;
  }
});

const databaseUrl = process.env.TASKROUTE_TEST_DATABASE_URL;
test("serializes checkout reserves and accounts for a paid order still liable for refunds", { skip: !databaseUrl }, async (context) => {
  const database = new Pool({ connectionString: databaseUrl });
  const schema = "reserve_test_" + randomUUID().replaceAll("-", "");
  await database.query("CREATE SCHEMA " + schema);
  const isolatedUrl = new URL(databaseUrl!);
  isolatedUrl.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = isolatedUrl.toString();
  let balance = 8_000_000;
  let whileReadingBalance: (() => Promise<void>) | undefined;
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const account = "https://testnet.mirrornode.hedera.com/api/v1/accounts/" + seller;
    if (String(input) === account + "/tokens?token.id=" + vouchAsset) {
      return Response.json({ tokens: [{ token_id: vouchAsset, balance: 4000 }] });
    }
    assert.equal(String(input), account);
    await whileReadingBalance?.();
    return Response.json({ account: seller, deleted: false, balance: { balance } });
  });

  try {
    const args = {
      task: "Get a current BTC/USD market snapshot", pair: "BTC-USD", amount: price,
      supplierBudget: supplier, payTo: seller, feePayer: "0.0.7162784",
      expiresAt: new Date(Date.now() + 60_000), deadlineAt: new Date(Date.now() + 120_000),
    };
    const [first, second] = await Promise.all([issueQuote(args), issueQuote(args)]);
    assert.equal(await treasuryCanQuote(seller, price, supplier), true);
    whileReadingBalance = async () => {
      const { rows: [row] } = await database.query(
        "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS unlocked", ["taskroute-treasury:" + seller],
      );
      assert.equal(row.unlocked, true, "The balance request should run outside the treasury lock.");
    };
    // Exercise the lock check separately from simultaneous calls to avoid racing a successful transaction.
    assert.equal(await reserveCheckout({ ...first, amount: "1" }, "native"), false);
    whileReadingBalance = undefined;
    const attempts = await Promise.all([reserveCheckout(first, "native"), reserveCheckout(second, "evm", evmIntent)]);
    assert.equal(attempts.filter(Boolean).length, 1);
    assert.equal(await treasuryCanQuote(seller, price, supplier), false);

    const reserved = attempts[0] ? first : second;
    const unreserved = attempts[0] ? second : first;
    const tx = "0.0.7162784-1796400000-123456789";
    const payment = await claimPayment(reserved.id, "0.0.4321", tx, "test-payment");
    assert.ok(payment);
    await confirmFixturePayment(reserved.id, tx);
    await database.query("UPDATE " + schema + ".taskroute_orders SET status='refund_pending' WHERE id=$1", [reserved.id]);
    assert.equal(await reserveCheckout(unreserved, "evm", evmIntent), false);
    balance = 16_000_000;
    whileReadingBalance = async () => {
      await database.query("UPDATE " + schema + ".taskroute_orders SET supplier_cost=1000000,updated_at=clock_timestamp() WHERE id=$1",
        [reserved.id]);
    };
    assert.equal(await reserveCheckout(unreserved, "evm", evmIntent), false, "Do not use a balance read concurrent with recorded spend.");
    whileReadingBalance = undefined;
    // Repeated preparation by the same buyer and proof reuses the original reservation.
    assert.equal(await reserveCheckout(unreserved, "evm", evmIntent), true);
    assert.equal(await reserveCheckout(unreserved, "evm", evmIntent), true);
    assert.equal(await reserveCheckout(unreserved, "evm", { ...evmIntent, proof: "b".repeat(64) }), false);

    assert.deepEqual(await recentRefundLosses(seller), { totalLoss: 0n, deliveredCount: 0n });
    await database.query("UPDATE " + schema + ".taskroute_orders SET status='refunded', refund_amount=amount," +
      " supplier_cost=1000000, refund_fee=240000 WHERE id=$1", [reserved.id]);
    assert.deepEqual(await recentRefundLosses(seller), { totalLoss: 1_240_000n, deliveredCount: 0n });
    await database.query("UPDATE " + schema + ".taskroute_orders SET status='delivered', settlement_verified=true WHERE id=$1",
      [unreserved.id]);
    assert.deepEqual(await recentRefundLosses(seller), { totalLoss: 1_240_000n, deliveredCount: 1n });
    assert.deepEqual(await recentRefundLosses("0.0.9999"), { totalLoss: 0n, deliveredCount: 0n });

    balance = 100_000_000;
    assert.equal(await canFundVouchQuote(seller, 4000n), true);
    const tokenOrder = await issueQuote({ ...args, supplierProvider: "vouch", supplierOfferAtomic: "4000" });
    assert.equal(await reserveCheckout(tokenOrder, "native"), true);
    assert.equal(await canFundVouchQuote(seller, 1n), false, "An existing lease reserves the available token balance.");
    await database.query("UPDATE " + schema + ".taskroute_orders SET treasury_hold_until=now()-interval '1 second' WHERE id=$1",
      [tokenOrder.id]);
    assert.equal(await canFundVouchQuote(seller, 4000n), true, "Expired unpaid leases no longer consume token capacity.");

    const priced = await issueQuote({ ...args, refundLoss: "500000" });
    const previousCost = process.env.TASKROUTE_JOB_COST_TINYBARS;
    try {
      process.env.TASKROUTE_JOB_COST_TINYBARS = "1";
      assert.equal(await reserveCheckout(priced, "native"), false, "A cost increase must not consume the refund allowance or margin.");
      process.env.TASKROUTE_JOB_COST_TINYBARS = "0";
      assert.equal(await reserveCheckout(priced, "native"), true, "The same terms can open checkout when the original economics hold.");
    } finally {
      if (previousCost === undefined) delete process.env.TASKROUTE_JOB_COST_TINYBARS;
      else process.env.TASKROUTE_JOB_COST_TINYBARS = previousCost;
    }
  } finally {
    await database.query("DROP SCHEMA " + schema + " CASCADE");
    await database.end();
  }
});
