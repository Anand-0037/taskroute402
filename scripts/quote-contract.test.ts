import assert from "node:assert/strict";
import { test } from "node:test";
import { GET as assistantGuide } from "../app/llms.txt/route";
import { GET as openApi } from "../app/openapi.json/route";
import { quoteRequest } from "../server/quotes";

type Schema = { properties?: Record<string, Schema>; required?: string[]; items?: Schema; const?: unknown; type?: string | string[] };

function checkDocumentedFields(value: unknown, schema: Schema, path: string) {
  if (schema.const !== undefined) assert.equal(value, schema.const, path);
  if (Array.isArray(value) && schema.items) {
    for (const item of value) checkDocumentedFields(item, schema.items, path + "[]");
  } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const fields = schema.properties ?? {};
    for (const key of schema.required ?? []) assert.ok(Object.hasOwn(value, key), path + "." + key + " is required");
    for (const [key, field] of Object.entries(value)) {
      assert.ok(Object.hasOwn(fields, key), path + "." + key + " needs documentation");
      checkDocumentedFields(field, fields[key], path + "." + key);
    }
  } else if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const type = value === null ? "null" : typeof value;
    const integer = typeof value === "number" && Number.isInteger(value);
    assert.ok(types.includes(type) || (integer && types.includes("integer")), path + " has the wrong type");
  }
}

test("the documented quote branches cover actual price, budget and clarification responses", async t => {
  const spec = await openApi().json();
  const variants: Schema[] = spec.paths["/api/quote"].post.responses["200"].content["application/json"].schema.oneOf;
  const oracle = "https://oracle7-production.up.railway.app";
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    assert.equal(String(url), oracle + "/quote/BTC-USD");
    return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
      x402Version: 2, resource: { url: oracle + "/quote/:pair", mimeType: "application/json" },
      accepts: [{ network: "hedera:testnet", asset: "0.0.0", amount: "1000000", scheme: "exact",
        payTo: "0.0.11716440", maxTimeoutSeconds: 120, extra: { feePayer: "0.0.7162784" } }],
    }) } });
  });
  for (const [input, kind] of [
    [{ task: "BTC/USD" }, "matched"], [{ task: "BTC/USD", maxPrice: "0.001", deadline: "hour" }, "budget"],
    [{ task: "What is the current price?" }, "clarify"],
  ] as const) {
    const result = await (await quoteRequest(input)).json();
    assert.equal(result.kind, kind);
    const contract = variants.find(entry => entry.properties?.kind.const === kind);
    assert.ok(contract, kind);
    checkDocumentedFields(result, contract, kind);
  }
});


test("the API discovery examples and assistant guide explain how to stop before payment", async () => {
  const spec = await openApi().json();
  const response = spec.paths["/api/capabilities"].get.responses["200"].content["application/json"];
  checkDocumentedFields(response.example, response.schema, "capabilities");
  assert.match(spec.paths["/api/checkout/{id}"].post.description, /taskroute:00000000-0000-4000-8000-000000000001/);
  const guide = await assistantGuide().text();
  assert.match(guide, /https:\/\/taskroute402\.0xpay\.fun\/api\/quote/);
  assert.match(guide, /Never pay when the capability is `preview_only`/);
});

test("recognizes a Mainnet snapshot and requires explicit consent before checking a Testnet price", async t => {
  const spec = await openApi().json();
  const unavailable = spec.paths["/api/quote"].post.responses["200"].content["application/json"].schema.oneOf
    .find((entry: Schema) => entry.properties?.kind.const === "unavailable");
  let checks = 0;
  const oracle = "https://oracle7-production.up.railway.app";
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    checks++;
    assert.equal(String(url), oracle + "/quote/BTC-USD");
    return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
      x402Version: 2, resource: { url: oracle + "/quote/:pair", mimeType: "application/json" },
      accepts: [{ network: "hedera:testnet", asset: "0.0.0", amount: "1000000", scheme: "exact",
        payTo: "0.0.11716440", maxTimeoutSeconds: 120, extra: { feePayer: "0.0.7162784" } }],
    }) } });
  });
  for (const task of ["Get a current BTC/USD market snapshot", "Get a current BTC/USD market snapshot on Mainnet.",
    "On Hedera Mainnet, get a current BTC/USD market snapshot", "Get a current BTC/USD market snapshot on Testnet."]) {
    const input = { task, network: "hedera:mainnet", maxPrice: "0.05", deadline: "hour" };
    const result = await (await quoteRequest(input)).json();
    assert.equal(result.kind, "unavailable");
    assert.equal(result.requiresTestnetConfirmation, true);
    assert.equal(result.message, "BTC/USD snapshots are available on Hedera Testnet only.");
    assert.equal(result.quote, undefined);
    const previousChecks = checks;
    assert.ok(unavailable);
    checkDocumentedFields(result, unavailable, "mainnet");
    const next = await (await quoteRequest({ ...input, confirmTestnet: true })).json();
    assert.equal(checks, previousChecks + 1);
    assert.equal(next.kind, "matched");
    assert.equal(next.network, "hedera:testnet");
    assert.equal(next.buyerCap, "0.05");
    assert.equal(next.quote, undefined);
  }
});

test("the Mainnet fee lookup is free, explicit, and cannot be redirected using quote consent", async t => {
  const source = "https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate";
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, source);
    return Response.json({ current_rate: { cent_equivalent: 10, hbar_equivalent: 1,
      expiration_time: Math.ceil(Date.now() / 1000) + 600 } });
  });
  const task = "Show the Hedera network fee conversion on Mainnet.";
  const result = await (await quoteRequest({ task })).json();
  assert.equal(result.kind, "exchange-rate");
  assert.equal(result.network, "hedera:mainnet");
  assert.equal(result.source, source);
  assert.equal(result.quote, undefined);
  assert.equal((await quoteRequest({ task, network: "hedera:mainnet", confirmTestnet: true })).status, 400);
  assert.equal(fetch.mock.callCount(), 1);
});
