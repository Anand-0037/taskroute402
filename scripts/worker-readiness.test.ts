import { confirmFixturePayment } from "./order-fixture";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { GET as readReadiness } from "../app/api/readiness/route";
import { POST as checkout } from "../app/api/checkout/[id]/route";
import { GET as readOrder } from "../app/api/orders/[id]/route";
import { accessToken, claimPayment, issueQuote } from "../server/orders";
import { publishWorkerHeartbeat, workerHeartbeatSeconds, workerProtocolVersion, workerReady } from "../server/worker-readiness";

const databaseUrl = process.env.TASKROUTE_TEST_DATABASE_URL;

test("checkout readiness distinguishes the database, worker and seller reserve", { skip: !databaseUrl }, async (t) => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = "readiness_test_" + randomUUID().replaceAll("-", "");
  const isolatedUrl = new URL(databaseUrl!);
  isolatedUrl.searchParams.set("options", "-c search_path=" + schema);
  const isolated = new Pool({ connectionString: isolatedUrl.toString() });
  const seller = "0.0.1234";
  const anotherSeller = "0.0.1235";
  await admin.query("CREATE SCHEMA " + schema);
  process.env.DATABASE_URL = isolatedUrl.toString();
  process.env.HEDERA_SELLER_ACCOUNT_ID = seller;
  process.env.ORDER_ACCESS_SECRET = "offline readiness integration test secret";

  try {
    const order = await issueQuote({
      task: "Get the current ETH/USD price", pair: "ETH-USD", amount: "2000000", supplierBudget: "1000000",
      payTo: seller, feePayer: "0.0.7162784", deadlineAt: new Date(Date.now() + 600_000),
      expiresAt: new Date(Date.now() + 120_000),
    });
    const challenge = () => checkout(new Request("http://localhost/api/checkout/" + order.id, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "0.0.4321" }),
    }), { params: Promise.resolve({ id: order.id }) });

    assert.equal(await workerReady(seller), false, "A configured DB without a worker must fail closed");
    const unavailable = await challenge();
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.has("payment-required"), false);

    await publishWorkerHeartbeat(anotherSeller);
    assert.equal(await workerReady(seller), false);
    await publishWorkerHeartbeat(seller);
    assert.equal(await workerReady(anotherSeller), false, "A heartbeat cannot authorize a different configured seller");
    assert.equal(await workerReady(seller), true);
    let balance = 2_589_195;
    let mirrorAvailable = true;
    const mirror = t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(url, "https://testnet.mirrornode.hedera.com/api/v1/accounts/" + seller);
      if (!mirrorAvailable) return new Response(null, { status: 503 });
      return Response.json({ account: seller, deleted: false, balance: { balance } });
    });
    try {
      const underfunded = await (await readReadiness()).json();
      assert.equal(underfunded.workerReady.testnet, true);
      assert.equal(underfunded.checkoutAvailable.testnet, false);
      assert.equal(underfunded.testnetCheckoutBlocker, "reserve");

      balance = 10_000_000;
      const funded = await (await readReadiness()).json();
      assert.equal(funded.checkoutAvailable.testnet, true);
      assert.equal(funded.checkoutAvailable.mainnet, false);
      assert.equal(funded.testnetCheckoutBlocker, null);

      mirrorAvailable = false;
      const unverified = await (await readReadiness()).json();
      assert.equal(unverified.checkoutAvailable.testnet, false);
      assert.equal(unverified.testnetCheckoutBlocker, "reserve_unverified");
    } finally {
      mirror.mock.restore();
    }

    const ready = await challenge();
    assert.equal(ready.status, 402);
    assert.equal(ready.headers.has("payment-required"), true);

    await isolated.query(
      "UPDATE taskroute_worker_heartbeats SET observed_at=statement_timestamp()-make_interval(secs => $2) WHERE seller=$1",
      [seller, workerHeartbeatSeconds + 1],
    );
    assert.equal(await workerReady(seller), false);
    assert.equal((await challenge()).status, 503);

    await publishWorkerHeartbeat(seller);
    await isolated.query("UPDATE taskroute_worker_heartbeats SET protocol_version=$2 WHERE seller=$1",
      [seller, workerProtocolVersion + 1]);
    assert.equal(await workerReady(seller), false);
    await publishWorkerHeartbeat(seller);
    await isolated.query("UPDATE taskroute_worker_heartbeats SET network='hedera:mainnet' WHERE seller=$1", [seller]);
    assert.equal(await workerReady(seller), false);

    await publishWorkerHeartbeat(seller);
    assert.equal((await challenge()).status, 402, "A healthy replacement worker restores checkout");

    const transaction = "0.0.7162784-1796400000-000000001";
    assert.ok(await claimPayment(order.id, "0.0.4321", transaction, "offline-fixture-fingerprint"));
    const paid = await confirmFixturePayment(order.id, transaction);
    assert.ok(paid);
    const token = accessToken(paid);
    assert.ok(token);
    await isolated.query("DELETE FROM taskroute_worker_heartbeats");
    assert.equal(await workerReady(seller), false);
    const receipt = await readOrder(new Request("http://localhost/api/orders/" + order.id, {
      headers: { Authorization: "Bearer " + token },
    }), { params: Promise.resolve({ id: order.id }) });
    assert.equal(receipt.status, 200, "A worker outage must not hide receipts for already-paid orders");
    assert.equal((await receipt.json()).status, "paid");
  } finally {
    await isolated.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
