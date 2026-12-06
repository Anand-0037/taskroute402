import assert from "node:assert/strict";
import { test } from "node:test";
import { requestsVideo } from "../lib/video-task";
import { readVideoSupplierOffer } from "../server/video-supplier";
import { quoteRequest } from "../server/quotes";
import { planTask } from "../server/planner";
import { GET as openApi } from "../app/openapi.json/route";

const endpoint = "https://api.x402video.com/generate/seedance-fast/5s-720p";
const offer = {
  network: "eip155:8453", scheme: "exact",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payTo: "0x1fbcb8ca44d5047e7519823d24c6b30f1658cb4a",
  amount: "1050000", maxTimeoutSeconds: 120,
};

function challenge(terms = [offer], url = endpoint) {
  const payload = { x402Version: 2, resource: { url, mimeType: "application/json" }, accepts: terms };
  return new Response(null, { status: 402, headers: {
    "payment-required": Buffer.from(JSON.stringify(payload)).toString("base64"),
  } });
}

test("TaskRoute distinguishes video production from scripts and supplier searches", () => {
  assert.ok(requestsVideo("Make a 5-second vertical product video for a steel bottle"));
  assert.ok(requestsVideo("I need a vertical UGC ad for a water bottle"));
  assert.equal(requestsVideo("Find x402 suppliers for video generation"), false);
  assert.equal(requestsVideo("Write a short product video script"), false);
  assert.equal(requestsVideo("Create a storyboard for a 10-second video"), false);
  assert.equal(requestsVideo("Summarize this video transcript"), false);
});

test("video pricing requires one exact offer from the expected resource, network, asset and seller", async t => {
  let next = challenge([{ ...offer, network: "hedera:testnet" }]);
  t.mock.method(globalThis, "fetch", async () => next);
  await assert.rejects(readVideoSupplierOffer, /single supported/);
  for (const terms of [
    [{ ...offer, amount: "0" }],
    [{ ...offer, asset: "0x0000000000000000000000000000000000000000" }],
    [{ ...offer, payTo: "0x0000000000000000000000000000000000000000" }],
    [{ ...offer, scheme: "upto" }],
    [offer, offer],
  ]) {
    next = challenge(terms);
    await assert.rejects(readVideoSupplierOffer, /single supported/);
  }
  next = challenge([offer], endpoint + "?other=true");
  await assert.rejects(readVideoSupplierOffer, /different resource/);
  next = new Response(null, { status: 200 });
  await assert.rejects(readVideoSupplierOffer, /unsigned challenge/);
});

test("a buyer's video request shows public supplier terms and cannot create a payable quote", async t => {
  const task = "Make a 15-second UGC video ad for my unannounced product";
  let probes = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit) => {
    if (String(url) !== endpoint) {
      assert.ok(["api.blocky402.com", "api.testnet.blocky402.com", "facilitator.amnt.io", "spread-agent.vercel.app", "api.rhizo.reza.dev",
        "usevouch.fly.dev", "scoutbook-agent.fly.dev", "testnet.mirrornode.hedera.com", "mainnet-public.mirrornode.hedera.com"].includes(new URL(url).hostname));
      assert.equal(new Headers(options.headers).has("payment-signature"), false);
      return new Response(null, { status: 503 });
    }
    probes++;
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal((options.headers as Record<string, string>)["Payment-Signature"], undefined);
    assert.equal(JSON.parse(String(options.body)).ratio, "9:16");
    assert.doesNotMatch(String(options.body), /unannounced/i);
    return challenge();
  });
  // An ordinary request gets a multi-agent job plan. Its video price comes from the fixed public probe, never the brief.
  const ordinary = await (await quoteRequest({ task })).json();
  assert.equal(ordinary.kind, "job-plan");
  assert.equal(ordinary.videoSupplierOffer, undefined);
  assert.equal(ordinary.quote, undefined);
  assert.doesNotMatch(JSON.stringify(ordinary.plan.steps.map((step: { agent: string; endpoint: string }) => [step.agent, step.endpoint])), /unannounced/i);
  assert.equal(ordinary.plan.steps.find((step: { id: string }) => step.id === "video")?.costUsd, 3.15);
  assert.match(ordinary.plan.steps.find((step: { id: string }) => step.id === "video")?.output ?? "", /15-second ad/);
  assert.ok(probes <= 1);
  const [testnet, mainnet, spec, plan] = await Promise.all([
    quoteRequest({ task, maxPrice: "1000", deadline: "hour", checkVideoSupplier: true }).then(response => response.json()),
    quoteRequest({ task, network: "hedera:mainnet", checkVideoSupplier: true }).then(response => response.json()),
    openApi().json(),
    planTask({ task, network: "hedera:testnet", allowExternal: true }),
  ]);
  assert.equal(probes, 1);
  assert.equal(plan.kind, "unsupported");
  assert.match(plan.message, /approved testnet supplier/);
  for (const result of [testnet, mainnet]) {
    assert.equal(result.kind, "unavailable");
    assert.equal(result.quote, undefined);
    assert.equal(result.estimatedTotal, undefined);
    assert.match(result.message, /not been charged/);
    assert.equal(result.videoSupplierOffer.network, "eip155:8453");
    assert.equal(result.videoSupplierOffer.amountAtomic, "1050000");
    assert.ok(Date.parse(result.videoSupplierOffer.checkedAt) > 0);
  }
  const variants = spec.paths["/api/quote"].post.responses["200"].content["application/json"].schema.oneOf;
  const unavailable = variants.find((item: { properties?: { kind?: { const?: string } } }) => item.properties?.kind?.const === "unavailable");
  assert.deepEqual(Object.keys(unavailable.properties.videoSupplierOffer.properties).sort(), Object.keys(testnet.videoSupplierOffer).sort());
  const longer = await (await quoteRequest({ task: "Create a 30-second UGC video ad for my unannounced product" })).json();
  assert.equal(longer.kind, "job-plan");
  assert.equal(longer.plan.steps.find((step: { id: string }) => step.id === "video")?.costUsd, 6.3);
  assert.match(longer.plan.steps.find((step: { id: string }) => step.id === "video")?.output ?? "", /30-second ad/);
});
