import { readBoundedJson } from "../server/request-json";
import { evmCheckout } from "../server/evm-checkout";
import { POST as quotePost } from "../app/api/quote/route";
import assert from "node:assert/strict";
import { test } from "node:test";
import { quoteRequest } from "../server/quotes";
import { mayNeedOrderBudget, requestNetworkHint } from "../lib/request-kind";
import { checkoutUpstream, relayCheckout } from "../server/checkout-upstream";

test("rejects unsupported work, both networks, and multiple market assets before calling suppliers", async t => {
  const call = t.mock.method(globalThis, "fetch", async () => { throw Error("A rejected request must not fetch"); });
  const tasks: [string, RegExp][] = [
    ["Export the Hedera x402 directory as CSV and get the historical ETH/USD price", /separate tasks/],
    ["Get the Hedera network exchange rate on both testnet and mainnet", /one Hedera network/],
    ["Get ETH/USD and BTC/USD prices", /one asset per snapshot/],
  ];
  for (const [task, expected] of tasks) {
    const value = await (await quoteRequest({ task })).json();
    assert.match(value.message, expected);
    assert.equal(value.quote, undefined);
    if (task.includes("BTC/USD")) assert.deepEqual(value.alternatives.map(({ label }: { label: string }) => label), ["BTC/USD", "ETH/USD"]);
  }
  assert.equal(call.mock.callCount(), 0);
});

test("stops video work and dependent lookups before calling a provider", async t => {
  const outbound = t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const host = new URL(String(target)).hostname;
    assert.ok(["api.blocky402.com", "facilitator.amnt.io"].includes(host));
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    return new Response(null, { status: 503 });
  });
  const request = (task: string) => quoteRequest({ network: "hedera:mainnet", task });
  const lookup = "Show the Hedera fee conversion";
  const mixed = await (await request(lookup + " and generate a video")).json();
  assert.equal(mixed.kind, "unavailable");
  assert.match(mixed.message, /cannot fulfill together/);
  assert.deepEqual(mixed.work.steps, [lookup, "generate a video"]);
  assert.equal(mixed.quote, undefined);
  assert.equal(mixed.supplierDiscovery.state, "unavailable");
  assert.ok(outbound.mock.callCount() > 0, "Only the catalog was checked");
  outbound.mock.resetCalls();

  const dependent = await (await request(lookup + " then find x402 suppliers using that result")).json();
  assert.equal(dependent.kind, "clarify");
  assert.match(dependent.message, /earlier result/);
  assert.equal(dependent.quote, undefined);
  const draft = await (await quoteRequest({ task: "Write a short note about Hedera; " + lookup + " on Mainnet" })).json();
  assert.equal(draft.kind, "unavailable");
  assert.deepEqual(draft.work.steps, ["Write a short note about Hedera", lookup + " on Mainnet"]);
  assert.equal(draft.quote, undefined);
  const implicitDependency = await (await request(lookup + " and find x402 suppliers that accept this rate")).json();
  assert.equal(implicitDependency.kind, "clarify");
  assert.equal(outbound.mock.callCount(), 0);
});

test("runs a Mainnet fee and supplier lookup in one request without opening checkout", async t => {
  const mainnet = "hedera:mainnet";
  const rateTask = "Show the Hedera fee conversion on Mainnet";
  const catalogTask = "export the x402 directory as CSV";
  const outbound = t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(target));
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    if (url.href === "https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate") {
      return Response.json({ current_rate: {
        cent_equivalent: 45, hbar_equivalent: 10, expiration_time: Math.floor(Date.now() / 1000) + 60,
      } });
    }
    if (url.href === "https://api.rhizo.reza.dev/v1/models") return Response.json({ object: "list", data: [] });
    if (url.hostname === "api.rhizo.reza.dev" || url.hostname === "usevouch.fly.dev") {
      const terms = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: url.origin + url.pathname }, accepts: [] })).toString("base64");
      return new Response(null, { status: 402, headers: { "payment-required": terms } });
    }
    assert.ok(["api.blocky402.com", "facilitator.amnt.io"].includes(url.hostname), url.href);
    assert.equal(url.searchParams.get("network"), mainnet);
    return Response.json({ pagination: { total: 2 }, items: [
      { resource: "https://example.org/mainnet", accepts: [{ network: mainnet, asset: "0.0.0", amount: "10" }] },
      { resource: "https://example.org/testnet", accepts: [{ network: "hedera:testnet", asset: "0.0.0", amount: "20" }] },
    ] });
  });

  const response = await quotePost(new Request("http://localhost/api/quote", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ task: rateTask + " and " + catalogTask, maxPrice: "1", deadline: "hour" }),
  }));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.has("payment-required"), false);
  assert.equal(result.kind, "combined");
  assert.equal(result.network, mainnet);
  assert.equal(result.complete, true);
  assert.equal(result.quote, undefined);
  assert.deepEqual(result.results.map(({ task, result }: { task: string; result: { kind: string; network: string; quote?: unknown } }) =>
    [task, result.kind, result.network, result.quote]), [
    [rateTask, "exchange-rate", mainnet, undefined],
    [catalogTask, "catalog", mainnet, undefined],
  ]);
  assert.equal(result.results[0].result.usdPerHbar, "0.04500000");
  assert.match(result.results[1].result.csv, /example\.org\/mainnet/);
  assert.doesNotMatch(result.results[1].result.csv, /example\.org\/testnet/);
  assert.equal(outbound.mock.callCount(), 8);
});

test("reports an unavailable step and partial catalog coverage without discarding the CSV", async t => {
  const outbound = t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
    const url = new URL(String(target));
    if (url.hostname !== "api.blocky402.com") return new Response(null, { status: 503 });
    return Response.json({ pagination: { total: 1 }, items: [
      { resource: "https://example.org/mainnet", accepts: [{ network: "hedera:mainnet", asset: "0.0.0", amount: "10" }] },
    ] });
  });
  const mismatch = await quoteRequest({ task: "Show the Hedera fee conversion on Testnet and export the Mainnet x402 directory as CSV" });
  assert.equal(mismatch.status, 400);
  assert.equal(outbound.mock.callCount(), 0);

  const response = await quoteRequest({ network: "hedera:mainnet", task: "Show the Hedera fee conversion and export the x402 directory as CSV" });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.kind, "combined");
  assert.equal(result.complete, false);
  assert.equal(result.quote, undefined);
  assert.match(result.message, /incomplete|unavailable/);
  assert.equal(result.results[0].result.kind, "unavailable");
  assert.match(result.results[0].result.message, /Mirror Node/);
  assert.equal(result.results[1].result.kind, "catalog");
  assert.equal(result.results[1].result.partial, true);
  assert.match(result.results[1].result.csv, /example\.org\/mainnet/);
});

test("reads an explicit network without mistaking a domain or chat prompt for a network selection", async t => {
  assert.equal(requestNetworkHint("Find x402 endpoints at testnet.example.org"), undefined);
  assert.equal(requestNetworkHint("Ask Rhizo: compare testnet and mainnet in general"), undefined);
  assert.equal(requestNetworkHint("Show the Hedera fee conversion rate on mainnet"), "hedera:mainnet");

  assert.equal(mayNeedOrderBudget("What is BTC worth?"), true);
  assert.equal(mayNeedOrderBudget("Ask Rhizo: write a short poem"), true);
  assert.equal(mayNeedOrderBudget("Find x402 services for BTC prices"), false);
  assert.equal(mayNeedOrderBudget("Generate a short product video"), false);

  const fetchSpy = t.mock.method(globalThis, "fetch", async () => { throw Error("Must not fetch"); });
  const conflict = await quoteRequest({ task: "Show the Hedera fee conversion rate on mainnet", network: "hedera:testnet" });
  assert.equal(conflict.status, 400);
  assert.match((await conflict.json()).message, /different network/);

  assert.equal(fetchSpy.mock.callCount(), 0);
});

test("the checkout relay retains x402 headers and stops at the pinned host", async t => {
  const previous = process.env.TASKROUTE_CHECKOUT_UPSTREAM;
  process.env.TASKROUTE_CHECKOUT_UPSTREAM = "https://taskroute-lab.trycloudflare.com";
  try {
    const respond: (url: string, options?: RequestInit) => Promise<Response> = async () => new Response("{}", {
      status: 402, headers: { "Content-Type": "application/json", "PAYMENT-REQUIRED": "challenge", "Set-Cookie": "irrelevant=test" },
    });
    const upstream = t.mock.method(globalThis, "fetch", respond);
    const path = "/api/checkout/9a3bc20c-4afb-452f-a150-a63145af9d10";
    const request = new Request("https://taskroute402.0xpay.fun" + path, {
      method: "POST", body: '{"accountId":"0.0.12"}', headers: { "Content-Type": "application/json", Cookie: "unrelated=private" },
    });
    const result = await relayCheckout(path, request);
    assert.equal(result.status, 402);
    assert.equal(result.headers.get("payment-required"), "challenge");
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal(result.headers.get("set-cookie"), null);
    const [url, init] = upstream.mock.calls[0].arguments;
    assert.equal(url, "https://taskroute-lab.trycloudflare.com" + path);
    assert.equal(init?.body, '{"accountId":"0.0.12"}');
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).has("cookie"), false);
    upstream.mock.mockImplementationOnce(async () => Response.json({ message: "No payment was submitted." },
      { status: 503, headers: { "Retry-After": "10" } }));
    const paused = await relayCheckout(path);
    assert.equal(paused.status, 503);
    assert.equal(paused.headers.get("retry-after"), "10");
    assert.equal((await paused.json()).message, "No payment was submitted.");
    const forwardedCount = upstream.mock.callCount();
    const oversized = new Request("https://taskroute402.0xpay.fun" + path, {
      method: "POST", body: " ".repeat(16_385), headers: { "Content-Length": "1" },
    });
    assert.equal((await relayCheckout(path, oversized)).status, 413);
    assert.equal(upstream.mock.callCount(), forwardedCount);
    process.env.TASKROUTE_CHECKOUT_UPSTREAM = "https://example.org";
    assert.equal(checkoutUpstream(), null);
    await assert.rejects(relayCheckout(path), /unavailable/);
  } finally {
    if (previous === undefined) delete process.env.TASKROUTE_CHECKOUT_UPSTREAM;
    else process.env.TASKROUTE_CHECKOUT_UPSTREAM = previous;
  }
});

test("permanent checkout uses one explicitly pinned hosting or project hostname", async t => {
  const keys = ["TASKROUTE_CHECKOUT_UPSTREAM", "TASKROUTE_CHECKOUT_ALLOWED_HOST", "TASKROUTE_PUBLIC_URL"] as const;
  const previous = keys.map(key => process.env[key]);
  try {
    process.env.TASKROUTE_PUBLIC_URL = "https://taskroute402.0xpay.fun";
    const pairs = [
      ["https://taskroute-worker.onrender.com", "taskroute-worker.onrender.com", true],
      ["https://taskroute-prod.up.railway.app/", "taskroute-prod.up.railway.app", true],
      ["https://checkout.taskroute402.0xpay.fun", "checkout.taskroute402.0xpay.fun", true],
      ["https://taskroute-worker.onrender.com", "other.onrender.com", false],
      ["https://taskroute-worker.onrender.com", undefined, false],
      ["https://taskroute-worker.onrender.com:8443", "taskroute-worker.onrender.com", false],
      ["https://taskroute-worker.onrender.com/api", "taskroute-worker.onrender.com", false],
      ["https://taskroute-worker.onrender.com/?debug=1", "taskroute-worker.onrender.com", false],
      ["https://user@taskroute-worker.onrender.com", "taskroute-worker.onrender.com", false],
      ["http://checkout.taskroute402.0xpay.fun", "checkout.taskroute402.0xpay.fun", false],
      ["https://taskroute402.0xpay.fun", "taskroute402.0xpay.fun", false],
      ["https://127.0.0.1", "127.0.0.1", false],
      ["https://taskroute-lab.trycloudflare.com", "checkout.taskroute402.0xpay.fun", false],
    ] as const;
    for (const [url, host, allowed] of pairs) {
      process.env.TASKROUTE_CHECKOUT_UPSTREAM = url;
      if (host === undefined) delete process.env.TASKROUTE_CHECKOUT_ALLOWED_HOST;
      else process.env.TASKROUTE_CHECKOUT_ALLOWED_HOST = host;
      assert.equal(checkoutUpstream(), allowed ? new URL(url).origin : null, url);
    }
    const checkoutHost = "https://checkout.taskroute402.0xpay.fun";
    process.env.TASKROUTE_CHECKOUT_UPSTREAM = checkoutHost;
    process.env.TASKROUTE_CHECKOUT_ALLOWED_HOST = new URL(checkoutHost).hostname;
    const permanent = t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(url, checkoutHost + "/api/readiness");
      return Response.json({ workerReady: { testnet: true } });
    });
    assert.equal((await relayCheckout("/api/readiness")).status, 200);
    await assert.rejects(relayCheckout("/api/catalog"), /unavailable/);
    assert.equal(permanent.mock.callCount(), 1);
  } finally {
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
});

test("rejects oversized quote bodies before parsing them", async () => {
  const oversized = await quotePost(new Request("http://localhost/api/quote", {
    method: "POST",
    body: JSON.stringify({ task: "€".repeat(5500) }),
  }));
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).kind, "invalid");
  const invalid = await quotePost(new Request("http://localhost/api/quote", {
    method: "POST", body: "{",
  }));
  assert.equal(invalid.status, 400);
});

test("oversized MetaMask requests are stopped before looking up the quote", async () => {
  const result = await evmCheckout(new Request("http://localhost/api/checkout/unused/evm", {
    method: "POST", body: " ".repeat(16_385),
  }), "unused");
  assert.equal(result.status, 413);
});

test("bounded JSON cancels an incomplete stream and handles a split UTF-8 body", async () => {
  const url = "http://localhost/api/checkout/unused";
  let cancelled = false;
  const incomplete = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"accountId":')); },
    cancel() { cancelled = true; },
  });
  const options = { method: "POST", body: incomplete, duplex: "half" } as const;
  const interrupted = await readBoundedJson(new Request(url, options), 16_384, 5);
  assert.equal(interrupted.status, 408);
  assert.equal(cancelled, true);

  const sample = new TextEncoder().encode(JSON.stringify({ task: "€" }));
  const euroOffset = sample.indexOf(0xe2);
  const split = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(sample.slice(0, euroOffset + 1));
      controller.enqueue(sample.slice(euroOffset + 1));
      controller.close();
    },
  });
  const splitOptions = { method: "POST", body: split, duplex: "half" } as const;
  assert.deepEqual(await readBoundedJson(new Request(url, splitOptions), sample.length),
    { status: 200, value: { task: "€" } });
});
