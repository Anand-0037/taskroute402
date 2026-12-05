import assert from "node:assert/strict";
import { test } from "node:test";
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
    assert.ok(types.includes(value === null ? "null" : typeof value), path + " has the wrong type");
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
