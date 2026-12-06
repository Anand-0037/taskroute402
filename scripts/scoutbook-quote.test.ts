import { publicCheckoutBlocker } from "../server/checkout-readiness";
import { probeReadiness } from "../server/readiness-probe";
import { workerProtocolVersion } from "../server/worker-readiness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { scoutbookFeed } from "../lib/scoutbook-task";
import { quoteRequest } from "../server/quotes";
import { scoutbookFeePayer, scoutbookPayTo } from "../server/scoutbook";

test("Scoutbook requires Mainnet-to-Testnet confirmation and cannot issue checkout when disabled", async t => {
  const flag = process.env.TASKROUTE_SCOUTBOOK_TESTNET;
  process.env.TASKROUTE_SCOUTBOOK_TESTNET = "false";
  t.after(() => {
    if (flag === undefined) delete process.env.TASKROUTE_SCOUTBOOK_TESTNET;
    else process.env.TASKROUTE_SCOUTBOOK_TESTNET = flag;
  });
  const url = "https://scoutbook-agent.fly.dev/testnet/api/feed";
  const fetch = t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(target), url);
    assert.equal(init?.body, undefined);
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
      x402Version: 2, resource: { url, mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "5000000",
        payTo: scoutbookPayTo, maxTimeoutSeconds: 300, extra: { feePayer: scoutbookFeePayer } }],
    }) } });
  });
  const input = { task: scoutbookFeed.exampleTask, network: "hedera:mainnet" };
  const gated = await (await quoteRequest(input)).json();
  assert.equal(gated.requiresTestnetConfirmation, true);
  assert.equal(gated.quote, undefined);
  assert.equal(fetch.mock.callCount(), 0);

  const preview = await (await quoteRequest({ ...input, confirmTestnet: true })).json();
  assert.equal(preview.kind, "matched");
  assert.equal(preview.capabilityId, scoutbookFeed.id);
  assert.equal(preview.network, "hedera:testnet");
  assert.equal(preview.supplierMinimum, "0.05");
  assert.match(preview.message, /preview/i);
  assert.equal(preview.quote, undefined);
  assert.equal(fetch.mock.callCount(), 1);

  const mixed = await (await quoteRequest({ task: "Show the Hedera network fee conversion; " + scoutbookFeed.exampleTask,
    network: "hedera:testnet" })).json();
  assert.equal(mixed.capabilityId, "mixed-work");
  assert.equal(mixed.quote, undefined);
  assert.equal(mixed.work.steps.length, 2);
  assert.match(mixed.message, /preview/i);
  assert.equal(fetch.mock.callCount(), 2, "The free lookup stays inside the combined order during pricing");
});

test("a relayed Scoutbook quote needs explicit readiness from the matching checkout release", async t => {
  const build = "c".repeat(40);
  const origin = "https://taskroute-scoutbook.trycloudflare.com";
  const current = { TASKROUTE_SCOUTBOOK_TESTNET: "true", TASKROUTE_BUILD_SHA: build, TASKROUTE_CHECKOUT_UPSTREAM: origin };
  const previous = new Map(Object.keys(current).map(key => [key, process.env[key]]));
  const previousHost = process.env.TASKROUTE_CHECKOUT_ALLOWED_HOST;
  delete process.env.TASKROUTE_CHECKOUT_ALLOWED_HOST;
  Object.assign(process.env, current);
  t.after(() => {
    if (previousHost === undefined) delete process.env.TASKROUTE_CHECKOUT_ALLOWED_HOST;
    else process.env.TASKROUTE_CHECKOUT_ALLOWED_HOST = previousHost;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  let enabledAtOrigin = false;
  let originBuild = build;
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    assert.equal(String(url), origin + "/api/readiness");
    return Response.json({
      version: originBuild, release: { webSha: originBuild, checkoutSha: originBuild,
        requiredWorkerProtocol: workerProtocolVersion, checkoutWorkerProtocol: workerProtocolVersion,
        workerProtocols: [workerProtocolVersion], acceptingWorkerShas: [originBuild] },
      workerReady: { testnet: true }, checkoutAvailable: { testnet: true }, testnetCheckoutBlocker: null,
      mixedCheckoutAvailable: { testnet: true }, scoutbookCheckoutAvailable: { testnet: enabledAtOrigin },
    });
  });

  assert.equal((await probeReadiness()).scoutbookCheckoutAvailable.testnet, false);
  assert.equal(await publicCheckoutBlocker(false, false, false, "scoutbook"), "worker");

  enabledAtOrigin = true;
  assert.equal((await probeReadiness()).scoutbookCheckoutAvailable.testnet, true);
  assert.equal(await publicCheckoutBlocker(false, false, false, "scoutbook"), null);

  originBuild = "d".repeat(40);
  assert.equal((await probeReadiness()).scoutbookCheckoutAvailable.testnet, false);
  assert.equal(await publicCheckoutBlocker(false, false, false, "scoutbook"), "worker");
});
