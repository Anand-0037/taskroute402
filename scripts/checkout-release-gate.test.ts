import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheckoutBlocker } from "../server/checkout-readiness";
import { probeReadiness } from "../server/readiness-probe";
import { quoteRequest } from "../server/quotes";
import { workerProtocolVersion } from "../server/worker-readiness";

const release = "a".repeat(40);
const upstream = "https://taskroute-release.trycloudflare.com";
const supplier = "https://oracle7-production.up.railway.app/quote/BTC-USD";
const task = { task: "Get a current BTC/USD market snapshot", maxPrice: "0.05", deadline: "hour" };

test("split checkout requires matching release evidence before it advertises or opens a market order", async context => {
  const env = { TASKROUTE_BUILD_SHA: release, TASKROUTE_CHECKOUT_UPSTREAM: upstream,
    TASKROUTE_CHECKOUT_ALLOWED_HOST: undefined, TASKROUTE_VOUCH_FALLBACK: "false" };
  const original = Object.entries(env).map(([key, value]) => {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    return [key, previous] as const;
  });
  context.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  let protocol = workerProtocolVersion - 1;
  let checkoutSha: string | null = release;
  let accepting: (string | null)[] = [release];
  let protocols = [protocol];
  let readyWorker = true;
  const quoteForwards: unknown[] = [];
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, request?: RequestInit) => {
    const url = String(input);
    assert.equal(new Headers(request?.headers).has("payment-signature"), false);
    if (url === upstream + "/api/readiness") {
      return Response.json({
        version: release,
        workerReady: { testnet: readyWorker, mainnet: false },
        checkoutAvailable: { testnet: true, mainnet: false },
        testnetCheckoutBlocker: null,
        release: { webSha: release, checkoutSha, requiredWorkerProtocol: protocol, checkoutWorkerProtocol: protocol,
          acceptingWorkerShas: accepting, workerProtocols: protocols },
      });
    }
    if (url === upstream + "/api/quote") {
      quoteForwards.push(JSON.parse(String(request?.body)));
      return Response.json({ kind: "matched", capabilityId: "market-snapshot", message: "Returned from matching checkout." });
    }
    assert.equal(url, supplier);
    return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
      x402Version: 2, resource: { url: supplier, mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "1000000",
        payTo: "0.0.11716440", maxTimeoutSeconds: 120, extra: { feePayer: "0.0.7162784" } }],
    }) } });
  });
  async function expectBlocked() {
    const status = await probeReadiness();
    assert.equal(status.workerReady.testnet, false);
    assert.equal(status.checkoutAvailable.testnet, false);
    assert.equal(status.testnetCheckoutBlocker, "worker");
    assert.equal(await publicCheckoutBlocker(), "worker");
    const response = await quoteRequest(task, true);
    assert.equal(response.status, 200);
    assert.equal(await response.clone().json().then(data => data.quote), undefined);
    assert.match((await response.json()).message, /Quote preview only/);
    const preview = await (await quoteRequest({ task: task.task }, true)).json();
    assert.equal(preview.estimatedTotal, undefined, "An unverified refund allowance must not become a buyer price");
    assert.equal(preview.quote, undefined);
    assert.equal(quoteForwards.length, 0);
  }

  await expectBlocked();
  protocol = workerProtocolVersion;
  protocols = [protocol];
  checkoutSha = null;
  await expectBlocked();
  checkoutSha = release;
  accepting = [release, null];
  await expectBlocked();
  accepting = [release];
  protocols = [protocol - 1, protocol];
  await expectBlocked();
  protocols = [protocol];
  readyWorker = false;
  await expectBlocked();

  readyWorker = true;
  assert.equal((await probeReadiness()).checkoutAvailable.testnet, true);
  assert.equal(await publicCheckoutBlocker(), null);
  const matched = await (await quoteRequest(task, true)).json();
  assert.equal(matched.message, "Returned from matching checkout.");
  const preview = await (await quoteRequest({ task: task.task }, true)).json();
  assert.equal(preview.message, "Returned from matching checkout.");
  assert.deepEqual(quoteForwards, [{ ...task, network: "hedera:testnet" },
    { task: task.task, deadline: "asap", network: "hedera:testnet" }]);
});
