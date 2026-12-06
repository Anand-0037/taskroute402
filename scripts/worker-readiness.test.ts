import { releaseCommit } from "../server/readiness-observations";
import { confirmFixturePayment } from "./order-fixture";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { Pool } from "pg";
import { probeReadiness } from "../server/readiness-probe";
import { createPublicReadinessReader } from "../server/public-readiness";

import { POST as checkout } from "../app/api/checkout/[id]/route";
import { GET as readOrder } from "../app/api/orders/[id]/route";
import { accessToken, claimPayment, database, issueQuote, orderDatabasePool } from "../server/orders";
import { quoteRequest } from "../server/quotes";
import { refreshCatalog } from "../server/catalog";
import { orderWorkerReady, publishWorkerHeartbeat, workerHealth, workerHeartbeatSeconds, workerProtocolVersion, workerReady } from "../server/worker-readiness";
import { orderDbStatementTimeoutMs, workerQueueProgressSeconds } from "../server/worker-timing";

// Point-in-time worker assertions intentionally bypass the public display cache.
const readReadiness = async () => Response.json(await probeReadiness());
const databaseUrl = process.env.TASKROUTE_TEST_DATABASE_URL;

test("checkout readiness distinguishes the database, worker and seller reserve", { skip: !databaseUrl }, async (t) => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = "readiness_test_" + randomUUID().replaceAll("-", "");
  const isolatedUrl = new URL(databaseUrl!);
  isolatedUrl.searchParams.set("options", "-c search_path=" + schema);
  const isolated = new Pool({ connectionString: isolatedUrl.toString() });
  const seller = "0.0.1234";
  const anotherSeller = "0.0.1235";
  const oldBuild = process.env.TASKROUTE_BUILD_SHA;
  const webBuild = "b".repeat(40);
  const workerBuild = "a".repeat(40);
  t.after(() => {
    if (oldBuild === undefined) delete process.env.TASKROUTE_BUILD_SHA;
    else process.env.TASKROUTE_BUILD_SHA = oldBuild;
  });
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

    // Simulate a dropped idle connection in the isolated database. It must never end the worker.
    const workerPool = orderDatabasePool();
    assert.ok(workerPool.listenerCount("error") > 0);
    const idleClient = await workerPool.connect();
    const { rows: [backend] } = await idleClient.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    idleClient.release();
    const disconnectedClient = once(workerPool, "error", { signal: AbortSignal.timeout(5_000) });
    assert.equal((await admin.query("SELECT pg_terminate_backend($1) AS terminated", [backend.pid])).rows[0].terminated, true);
    await disconnectedClient;
    assert.equal((await workerPool.query("SELECT 1 AS alive")).rows[0].alive, 1);

    assert.equal(await workerReady(seller), false, "A configured DB without a worker must fail closed");
    const unavailable = await challenge();
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.has("payment-required"), false);

    process.env.TASKROUTE_BUILD_SHA = workerBuild;
    await publishWorkerHeartbeat(anotherSeller);
    assert.equal(await workerReady(seller), false);
    await publishWorkerHeartbeat(seller);
    assert.equal(await workerReady(anotherSeller), false, "A heartbeat cannot authorize a different configured seller");
    const observePool = t.mock.method(Pool.prototype, "query");
    assert.equal(await workerReady(seller), true);
    const heartbeatPool = observePool.mock.calls[0]?.this as Pool;
    observePool.mock.restore();
    assert.notEqual(heartbeatPool, workerPool);
    assert.ok(heartbeatPool.listenerCount("error") > 0, "The dedicated heartbeat pool must handle an idle disconnect.");
    const heartbeatClient = await heartbeatPool.connect();
    const { rows: [heartbeatBackend] } = await heartbeatClient.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    heartbeatClient.release();
    const heartbeatDisconnected = once(heartbeatPool, "error", { signal: AbortSignal.timeout(5_000) });
    assert.equal((await admin.query("SELECT pg_terminate_backend($1) AS terminated", [heartbeatBackend.pid])).rows[0].terminated, true);
    await heartbeatDisconnected;
    await publishWorkerHeartbeat(seller);
    assert.equal(await workerReady(seller), true);
    const mixedScoutbook = { pay_to: seller, subcontract_kind: "mixed_work", supplier_provider: "scoutbook" } as const;
    const originalScoutbookFlag = process.env.TASKROUTE_SCOUTBOOK_TESTNET;
    try {
      process.env.TASKROUTE_SCOUTBOOK_TESTNET = "false";
      assert.equal(await orderWorkerReady(mixedScoutbook), false, "A mixed order must enforce Scoutbook opt-in");
      assert.equal(await orderWorkerReady({ ...mixedScoutbook, supplier_provider: "oracle7" }), true);
      process.env.TASKROUTE_SCOUTBOOK_TESTNET = "true";
      assert.equal(await orderWorkerReady(mixedScoutbook), true);
      process.env.TASKROUTE_BUILD_SHA = webBuild;
      assert.equal(await orderWorkerReady(mixedScoutbook), false, "A mismatched worker cannot issue this checkout");
    } finally {
      if (originalScoutbookFlag === undefined) delete process.env.TASKROUTE_SCOUTBOOK_TESTNET;
      else process.env.TASKROUTE_SCOUTBOOK_TESTNET = originalScoutbookFlag;
    }
    process.env.TASKROUTE_BUILD_SHA = webBuild;
    let balance = 2_589_195;
    let mirrorAvailable = true;
    let facilitatorAvailable = false;
    let facilitatorReads = 0;
    const mirror = t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === "https://oracle7-production.up.railway.app/quote/BTC-USD") {
        return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
          x402Version: 2, resource: { url: "https://oracle7-production.up.railway.app/quote/:pair", mimeType: "application/json" },
          accepts: [{ network: "hedera:testnet", asset: "0.0.0", amount: "1000000", scheme: "exact",
            payTo: "0.0.11716440", maxTimeoutSeconds: 120, extra: { feePayer: "0.0.7162784" } }],
        }) } });
      }
      if (url === "https://api.testnet.blocky402.com/supported") {
        assert.equal(init?.method, undefined);
        facilitatorReads++;
        if (!facilitatorAvailable) return new Response(null, { status: 503 });
        return Response.json({ kinds: [{ network: "hedera:testnet", scheme: "exact", x402Version: 2,
          extra: { feePayer: "0.0.7162784" } }] });
      }
      assert.equal(url, "https://testnet.mirrornode.hedera.com/api/v1/accounts/" + seller);
      if (!mirrorAvailable) return new Response(null, { status: 503 });
      return Response.json({ account: seller, deleted: false, balance: { balance } });
    });
    try {
      const underfunded = await (await readReadiness()).json();
      assert.equal(underfunded.workerReady.testnet, true);
      assert.equal(underfunded.workerLive.testnet, true);
      assert.ok(Number.isFinite(Date.parse(underfunded.workerQueueProgressAt.testnet)));
      assert.equal(underfunded.checkoutAvailable.testnet, false);
      assert.equal(underfunded.testnetCheckoutBlocker, "reserve");
      const job = { task: "BTC/USD", maxPrice: "0.05", deadline: "hour" };
      const refused = await (await quoteRequest(job)).json();
      assert.equal(refused.kind, "unavailable");
      assert.equal(refused.quote, undefined);
      assert.match(refused.message, /0\.075 test HBAR of available seller funds/);

      assert.deepEqual(underfunded.dependencies, { database: "reachable", catalogStorage: "readable",
        worker: "ready", sellerReserve: "insufficient", facilitator: "not_checked" });
      assert.deepEqual(underfunded.release, { webSha: webBuild, checkoutSha: webBuild,
        requiredWorkerProtocol: workerProtocolVersion, checkoutWorkerProtocol: workerProtocolVersion,
        workerProtocols: [workerProtocolVersion], acceptingWorkerShas: [workerBuild] });
      assert.ok(Number.isFinite(Date.parse(underfunded.workerHeartbeatAt.testnet)));
      const unreachable = t.mock.method(orderDatabasePool(), "query", async () => {
        throw Object.assign(Error("private connection detail"), { code: "ECONNREFUSED" });
      });
      try {
        const disconnected = await (await readReadiness()).json();
        assert.equal(disconnected.databaseReady, false);
        assert.deepEqual(disconnected.dependencies, { database: "unreachable", catalogStorage: "not_checked",
          worker: "not_checked", sellerReserve: "not_checked", facilitator: "not_checked" });
        assert.equal(JSON.stringify(disconnected).includes("private connection"), false);
      } finally {
        unreachable.mock.restore();
      }
      await isolated.query("ALTER TABLE taskroute_catalog_snapshots RENAME TO hidden_catalog_snapshots");
      try {
        const noCatalog = await (await readReadiness()).json();
        assert.equal(noCatalog.databaseReady, true, "A catalog read failure cannot conceal PostgreSQL reachability");
        assert.equal(noCatalog.dependencies.catalogStorage, "unavailable");
        assert.equal(noCatalog.dependencies.worker, "ready");
      } finally {
        await isolated.query("ALTER TABLE hidden_catalog_snapshots RENAME TO taskroute_catalog_snapshots");
      }
      assert.equal(facilitatorReads, 0);

      balance = 10_000_000;
      const paymentUnavailable = await (await readReadiness()).json();
      assert.equal(paymentUnavailable.workerReady.testnet, true);
      assert.equal(paymentUnavailable.checkoutAvailable.testnet, false);
      assert.equal(paymentUnavailable.testnetCheckoutBlocker, "facilitator");
      assert.equal(paymentUnavailable.dependencies.facilitator, "unavailable");
      assert.equal(paymentUnavailable.dependencies.sellerReserve, "sufficient");
      assert.equal(facilitatorReads, 2);

      facilitatorAvailable = true;
      const concurrent = await Promise.all([readReadiness(), readReadiness()]);
      const funded = await concurrent[0].json();
      assert.equal((await concurrent[1].json()).checkoutAvailable.testnet, true);
      assert.equal(facilitatorReads, 3);
      assert.equal(funded.checkoutAvailable.testnet, true);
      assert.equal(funded.checkoutAvailable.mainnet, false);
      assert.equal(funded.testnetCheckoutBlocker, null);
      assert.equal(funded.dependencies.facilitator, "ready");

      const publicStatus = createPublicReadinessReader();
      assert.equal((await publicStatus())?.checkoutAvailable.testnet, true);
      await isolated.query("UPDATE taskroute_worker_instances SET queue_healthy=false WHERE seller=$1", [seller]);
      try {
        assert.equal((await publicStatus())?.checkoutAvailable.testnet, true, "The display is still within its cache window.");
        const currentCheckout = await challenge();
        assert.equal(currentCheckout.status, 503);
        assert.equal(currentCheckout.headers.has("payment-required"), false, "A cached positive status cannot prepare a payment.");
      } finally {
        await isolated.query("UPDATE taskroute_worker_instances SET queue_healthy=true WHERE seller=$1", [seller]);
      }

      mirrorAvailable = false;
      const unverified = await (await readReadiness()).json();
      assert.equal(unverified.checkoutAvailable.testnet, false);
      assert.equal(unverified.testnetCheckoutBlocker, "reserve_unverified");
      assert.equal(unverified.dependencies.sellerReserve, "unverified");
    } finally {
      mirror.mock.restore();
    }

    const ready = await challenge();
    assert.equal(ready.status, 402);
    assert.equal(ready.headers.has("payment-required"), true);

    const rhizoWorker = randomUUID();
    const standardWorker = randomUUID();
    await publishWorkerHeartbeat(seller, { queueProgressAgeMs: (workerQueueProgressSeconds - 1) * 1_000 });
    assert.equal(await workerReady(seller), true, "One bounded phase plus heartbeat publication time can elapse");
    const staleProgressMs = (workerQueueProgressSeconds + 1) * 1_000;
    await publishWorkerHeartbeat(seller, { queueProgressAgeMs: staleProgressMs });
    await publishWorkerHeartbeat(seller, { instanceId: rhizoWorker, rhizoEnabled: true, queueProgressAgeMs: staleProgressMs });
    const stalled = await workerHealth(seller);
    assert.equal(stalled.live, true, "Fresh heartbeats still establish process liveness");
    assert.equal(stalled.accepting, false, "Fresh heartbeats cannot authorize payments if queue progress stalled");
    assert.equal(stalled.rhizoReady, false, "A stalled specialist cannot authorize its route");
    assert.ok(stalled.queueProgressAt, "Readiness can still show the last queue progress");
    const stalledStatus = await (await readReadiness()).json();
    assert.equal(stalledStatus.workerLive.testnet, true);
    assert.equal(stalledStatus.workerReady.testnet, false);
    assert.equal(stalledStatus.checkoutAvailable.testnet, false);
    assert.equal(stalledStatus.testnetCheckoutBlocker, "worker");
    assert.equal(stalledStatus.dependencies.worker, "stalled");
    assert.deepEqual(stalledStatus.release.acceptingWorkerShas, []);
    const stalledCheckout = await challenge();
    assert.equal(stalledCheckout.status, 503);
    assert.equal(stalledCheckout.headers.has("payment-required"), false);

    await publishWorkerHeartbeat(seller, { instanceId: standardWorker, rhizoEnabled: false });
    assert.equal(await workerReady(seller), true, "One progressing worker restores the standard route");
    assert.equal(await workerReady(seller, true), false, "A standard worker cannot cover a stalled specialist");
    await publishWorkerHeartbeat(seller, { instanceId: rhizoWorker, rhizoEnabled: true, queueProgressAgeMs: null });
    assert.equal(await workerReady(seller, true), false, "A worker that has not processed the queue cannot authorize checkout");
    await publishWorkerHeartbeat(seller, { instanceId: rhizoWorker, rhizoEnabled: true });
    assert.equal(await workerReady(seller, true), true, "Fresh specialist progress restores the route");
    await isolated.query(
      "UPDATE taskroute_worker_instances SET observed_at=statement_timestamp()-make_interval(secs => $2) WHERE instance_id=$1",
      [rhizoWorker, workerHeartbeatSeconds + 1],
    );
    assert.equal(await workerReady(seller, true), false, "An expired Rhizo worker cannot be replaced by an ordinary worker");
    assert.equal(await workerReady(seller), true);
    await isolated.query("UPDATE taskroute_worker_instances SET queue_healthy=false WHERE seller=$1", [seller]);
    assert.equal((await workerHealth(seller)).live, true);
    assert.equal(await workerReady(seller), false, "Liveness cannot authorize payment after a queue storage failure");
    await isolated.query("DELETE FROM taskroute_worker_instances WHERE instance_id IN ($1,$2)", [rhizoWorker, standardWorker]);

    await isolated.query(
      "UPDATE taskroute_worker_instances SET observed_at=statement_timestamp()-make_interval(secs => $2) WHERE seller=$1",
      [seller, workerHeartbeatSeconds + 1],
    );
    assert.equal(await workerReady(seller), false);
    assert.equal((await challenge()).status, 503);

    await publishWorkerHeartbeat(seller);
    await isolated.query("UPDATE taskroute_worker_instances SET protocol_version=$2 WHERE seller=$1",
      [seller, workerProtocolVersion + 1]);
    const incompatible = await (await readReadiness()).json();
    assert.equal(incompatible.dependencies.worker, "incompatible");
    assert.deepEqual(incompatible.release.workerProtocols, [workerProtocolVersion + 1]);
    assert.deepEqual(incompatible.release.acceptingWorkerShas, []);
    assert.equal(await workerReady(seller), false);
    await publishWorkerHeartbeat(seller);
    await isolated.query("UPDATE taskroute_worker_instances SET network='hedera:mainnet' WHERE seller=$1", [seller]);
    assert.equal(await workerReady(seller), false);

    await publishWorkerHeartbeat(seller);
    assert.equal((await challenge()).status, 402, "A healthy replacement worker restores checkout");

    const transaction = "0.0.7162784-1796400000-000000001";
    assert.ok(await claimPayment(order.id, "0.0.4321", transaction, "offline-fixture-fingerprint"));
    const paid = await confirmFixturePayment(order.id, transaction);
    assert.ok(paid);
    const token = accessToken(paid);
    assert.ok(token);
    await isolated.query("DELETE FROM taskroute_worker_instances");
    assert.equal(await workerReady(seller), false);
    const receipt = await readOrder(new Request("http://localhost/api/orders/" + order.id, {
      headers: { Authorization: "Bearer " + token },
    }), { params: Promise.resolve({ id: order.id }) });
    assert.equal(receipt.status, 200, "A worker outage must not hide receipts for already-paid orders");
    assert.equal((await receipt.json()).status, "paid");
    const db = await database();
    const { rows: [timeout] } = await db.query<{ seconds: number }>(
      "SELECT extract(epoch FROM current_setting('statement_timeout')::interval)::integer AS seconds",
    );
    assert.equal(timeout.seconds, orderDbStatementTimeoutMs / 1_000);
    await assert.rejects(db.query("SELECT pg_sleep($1)", [orderDbStatementTimeoutMs / 1_000 + 0.25]),
      (error: unknown) => (error as { code?: string }).code === "57014" ||
        (error instanceof Error && error.message === "Query read timeout"),
      "An operation must stop waiting when it exceeds its SQL or transport deadline");
  } finally {
    await isolated.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});

test("recent catalog availability is visible without durable snapshot storage", async (t) => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  t.after(() => { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; });
  const before = await (await readReadiness()).json();
  assert.equal(before.catalogAvailability.mainnet, "unknown");
  assert.equal(before.dependencies.database, "unconfigured");
  const fetcher = t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    if (String(url).startsWith("https://api.blocky402.com/discovery/resources?")) {
      return Response.json({ pagination: { total: 0 }, items: [] });
    }
    return new Response(null, { status: 503 });
  });
  assert.equal((await refreshCatalog("hedera:mainnet")).available, true);
  const requestsAfterRefresh = fetcher.mock.callCount();
  const after = await (await readReadiness()).json();
  assert.equal(after.databaseReady, false);
  assert.equal(after.catalogFresh.mainnet, false);
  assert.equal(after.catalogAvailability.mainnet, "observed");
  assert.equal(fetcher.mock.callCount(), requestsAfterRefresh, "Readiness does not trigger catalog network I/O");
});

test("release metadata only publishes complete Git revisions", () => {
  assert.equal(releaseCommit("release candidate"), null);
  assert.equal(releaseCommit("abc1234"), null);
  assert.equal(releaseCommit("AB".repeat(20)), "ab".repeat(20));
});
