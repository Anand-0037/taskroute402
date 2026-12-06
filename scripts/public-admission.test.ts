import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { GET as capabilities } from "../app/api/capabilities/route";
import { POST as quote } from "../app/api/quote/route";
import { GET as readiness } from "../app/api/readiness/route";
import { database, orderDatabasePool } from "../server/orders";
import { admitPublicRequest } from "../server/public-admission";
import { publicCaller } from "../server/public-caller";
import { createPublicReadinessReader } from "../server/public-readiness";
import { workerProtocolVersion } from "../server/worker-readiness";
import { supplierPayTo } from "../server/worker-supplier";

const secret = "local synthetic public admission test secret";
const fixtureDatabase = process.env.TASKROUTE_TEST_DATABASE_URL;

function request(path: string, i: number, body?: object) {
  return new Request("https://taskroute.test/api/" + path, {
    headers: { "x-vercel-forwarded-for": "192.0.2." + i, "x-forwarded-for": "203.0.113." + i },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
}

test("caller keys ignore arbitrary forwards and group IPv6 clients", (t) => {
  const previous = process.env.VERCEL;
  t.after(() => { if (previous === undefined) delete process.env.VERCEL; else process.env.VERCEL = previous; });
  delete process.env.VERCEL;
  assert.equal(publicCaller(request("quote", 1), secret, "quote"), null);
  process.env.VERCEL = "1";
  const from = (ip: string) => new Request("https://taskroute.test", {
    headers: { "x-vercel-forwarded-for": ip, "x-forwarded-for": "192.0.2.100" },
  });
  assert.equal(publicCaller(from("invalid"), secret, "quote"), null);
  assert.equal(publicCaller(from("2001:db8::a"), secret, "quote"),
    publicCaller(from("2001:0db8:0:0:0:1:0:b"), secret, "quote"));
  assert.equal(publicCaller(from("::ffff:192.0.2.1"), secret, "quote"),
    publicCaller(request("quote", 1), secret, "quote"));
  assert.notEqual(publicCaller(request("quote", 1), secret, "quote"),
    publicCaller(request("quote", 2), secret, "quote"));
});

test("public readiness and quote admission remain bounded during local concurrent requests",
  { skip: !fixtureDatabase }, async (t) => {
    const admin = new Pool({ connectionString: fixtureDatabase });
    const schema = "admission_test_" + randomUUID().replaceAll("-", "");
    await admin.query("CREATE SCHEMA " + schema);
    const url = new URL(fixtureDatabase!);
    url.searchParams.set("options", "-c search_path=" + schema);
    process.env.DATABASE_URL = url.toString();
    process.env.VERCEL = "1";
    process.env.ORDER_ACCESS_SECRET = secret;
    process.env.HEDERA_SELLER_ACCOUNT_ID = "0.0.12341";
    const origin = "https://taskroute-readiness-fixture.trycloudflare.com";
    process.env.TASKROUTE_CHECKOUT_UPSTREAM = origin;
    process.env.TASKROUTE_BUILD_SHA = "6".repeat(40);
    let readinessChecks = 0;
    let quoteChecks = 0;
    let supplierOffline = false;
    const signedRequests: string[] = [];
    const build = process.env.TASKROUTE_BUILD_SHA;
    const originState = { databaseReady: true, checkoutAvailable: { testnet: true, mainnet: false },
      workerReady: { testnet: true, mainnet: false }, testnetCheckoutBlocker: null, version: build,
      release: { webSha: build, checkoutSha: build, requiredWorkerProtocol: workerProtocolVersion,
        checkoutWorkerProtocol: workerProtocolVersion, workerProtocols: [workerProtocolVersion], acceptingWorkerShas: [build] } };
    t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).has("payment-signature")) signedRequests.push(String(target));
      if (String(target) === origin + "/api/readiness") {
        readinessChecks++;
        await pause(100);
        return Response.json(originState);
      }
      assert.equal(String(target), "https://oracle7-production.up.railway.app/quote/BTC-USD");
      quoteChecks++;
      await pause(25);
      if (supplierOffline) return new Response(null, { status: 503 });
      return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
        x402Version: 2,
        resource: { url: "https://oracle7-production.up.railway.app/quote/:pair", mimeType: "application/json" },
        accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "1000000",
          payTo: supplierPayTo, maxTimeoutSeconds: 120, extra: { feePayer: "0.0.7162784" } }],
      }) } });
    });

    function measure(label: string, replies: { status: number; elapsed: number }[], upstream: number) {
      const sorted = replies.map(reply => reply.elapsed).sort((a, b) => a - b);
      const statuses: Record<number, number> = {};
      for (const { status } of replies) statuses[status] = (statuses[status] ?? 0) + 1;
      t.diagnostic(label + " " + JSON.stringify({ requests: replies.length, statuses, upstream,
        p95Ms: Math.ceil(sorted[Math.ceil(sorted.length * 0.95) - 1]), poolConnections: orderDatabasePool().totalCount }));
    }
    async function statusOf(invoke: () => Promise<Response>) {
      const start = performance.now();
      return { status: (await invoke()).status, elapsed: performance.now() - start };
    }
    const clear = (scope: string) => admin.query("DELETE FROM " + schema + ".taskroute_public_admission WHERE scope=$1", [scope]);
    const quoteRequest = (caller: number) => quote(request("quote", caller, { task: "Get a current BTC/USD market snapshot" }));

    try {
      await database();
      const statuses = await Promise.all(Array.from({ length: 100 }, (_, i) => statusOf(() => i % 2
        ? capabilities(request("capabilities", 1 + i % 20)) : readiness(request("readiness", 1 + i % 20)))));
      measure("100 readiness and capability requests", statuses, readinessChecks);
      assert.ok(statuses.every(reply => reply.status === 200));
      assert.equal(readinessChecks, 1);

      // Simulate a cold instance after warm callers and then two cold instances expiring the same row.
      const isolatedReaderA = createPublicReadinessReader();
      const isolatedReaderB = createPublicReadinessReader();
      assert.equal((await isolatedReaderA())?.checkoutAvailable.testnet, true);
      assert.equal(readinessChecks, 1);
      await pause(5_050);
      originState.checkoutAvailable.testnet = false;
      const refreshed = await Promise.all([isolatedReaderA(), isolatedReaderB()]);
      assert.ok(refreshed.every(entry => entry?.checkoutAvailable.testnet === false));
      assert.equal(readinessChecks, 2);
      const extra = await Promise.all(Array.from({ length: 65 }, () => readiness(request("readiness", 24))));
      assert.equal(extra.filter(reply => reply.status === 429).length, 5);

      const oneCaller = await Promise.all(Array.from({ length: 50 }, () => statusOf(() => quoteRequest(1))));
      measure("50 quotes from one caller", oneCaller, quoteChecks);
      assert.equal(quoteChecks, 8);
      assert.equal(oneCaller.filter(reply => reply.status === 429).length, 42);
      assert.equal(await quoteRequest(1).then(reply => reply.headers.get("Retry-After")), "30");
      const active = () => admin.query("SELECT id FROM " + schema + ".taskroute_public_admission WHERE scope='quote' AND active_until IS NOT NULL");
      assert.ok(oneCaller.filter(reply => reply.status !== 429).every(reply => reply.status === 200));
      assert.equal((await active()).rowCount, 0);

      supplierOffline = true;
      assert.equal((await quoteRequest(23)).status, 503);
      assert.equal((await active()).rowCount, 0, "Failed supplier probes release their concurrent slots.");
      supplierOffline = false;

      await clear("quote");
      let probes = quoteChecks;
      const mixed = await Promise.all(Array.from({ length: 100 }, (_, i) => statusOf(() => quoteRequest(1 + i % 20))));
      measure("100 simultaneous quotes across 20 callers", mixed, quoteChecks - probes);
      assert.ok(mixed.some(reply => reply.status === 429));
      assert.equal(mixed.filter(reply => reply.status !== 429).length, quoteChecks - probes);

      await clear("quote");
      probes = quoteChecks;
      for (let batch = 0; batch < 5; batch++) {
        await Promise.all(Array.from({ length: 20 }, (_, i) => quoteRequest(1 + i)));
      }
      assert.equal(quoteChecks - probes, 48, "Distributed global admission caps probes even after active slots are freed.");
      assert.equal((await active()).rowCount, 0);

      await clear("quote");
      const reservations = await Promise.all(Array.from({ length: 20 }, (_, i) => admitPublicRequest("quote", request("quote", 1 + i))));
      assert.ok(reservations.every(admission => admission.kind === "allowed"));
      assert.equal((await admitPublicRequest("quote", request("quote", 21))).kind, "limited");
      await admin.query("UPDATE " + schema + ".taskroute_public_admission SET active_until=now()-interval '1 second' WHERE scope='quote'");
      assert.equal((await admitPublicRequest("quote", request("quote", 21))).kind, "allowed");

      const discovery = await Promise.all(Array.from({ length: 13 }, () => admitPublicRequest("discovery", request("discovery", 1))));
      assert.equal(discovery.filter(admission => admission.kind === "limited").length, 1);
      assert.deepEqual(signedRequests, []);

      // Force a PostgreSQL failure at admission and verify routes stop before upstream I/O.
      await admin.query("ALTER TABLE " + schema + ".taskroute_public_admission RENAME TO unavailable_admission");
      probes = quoteChecks;
      assert.equal((await quoteRequest(30)).status, 503);
      assert.equal((await readiness(request("readiness", 30))).status, 503);
      assert.equal(quoteChecks, probes);
    } finally {
      await orderDatabasePool().end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  });

test("a timed-out readiness operation receives cancellation", async () => {
  const previous = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    let aborted = false;
    const read = createPublicReadinessReader(signal => new Promise((_resolve, reject) => {
      if (!signal) {
        setTimeout(() => reject(Error("Readiness received no abort signal")), 20);
        return;
      }
      signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
    }), 10);
    assert.equal(await read(), null);
    assert.equal(aborted, true);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
