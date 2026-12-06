import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { buildDiscoveryQuery } from "../server/discovery-query";
import { admitExternalDiscovery } from "../server/discovery-budget";
import { POST } from "../app/api/discovery/route";

test("keeps explicit domains and assets while broadening a single capability", () => {
  const query = buildDiscoveryQuery("Find x402 market prices at oracle7-production.up.railway.app for Bitcoin");
  assert.equal(query.domain, "oracle7-production.up.railway.app");
  assert.ok(query.terms.includes("btc price"));
  const transcription = buildDiscoveryQuery("I need something that can transcribe an audio recording");
  assert.ok(transcription.terms.includes("transcription"));
  assert.ok(!transcription.terms.some(term => term.includes("text to speech")));
  const compound = buildDiscoveryQuery("Transcribe my recording and draw a logo");
  assert.equal(compound.compound, true);
  assert.deepEqual(compound.terms, ["transcribe recording and draw logo"]);
});

test("rejects conflicting network and multiple-domain discovery before calling a provider", async t => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Invalid input must never reach providers"));
  const post = (value: object) => POST(new Request("http://localhost/api/discovery", { method: "POST", body: JSON.stringify(value) }));
  const both = await post({ query: "find market prices on mainnet and testnet", network: "hedera:testnet", includeWeb: true });
  assert.equal(both.status, 400);
  const domains = await post({ query: "search example.com and example.org", network: "hedera:mainnet", includeWeb: true });
  assert.equal(domains.status, 400);
  const privateInput = await post({ query: "search using api key: secret value", network: "hedera:testnet", includeWeb: true });
  assert.equal(privateInput.status, 400);
  const privateAI = await post({ query: "search using api key: secret value", network: "hedera:testnet", useAI: true });
  assert.equal(privateAI.status, 400);
});

test("shared discovery quotas isolate callers and preserve the daily limit under concurrency", {
  skip: !process.env.TASKROUTE_TEST_DATABASE_URL,
}, async t => {
  const url = new URL(process.env.TASKROUTE_TEST_DATABASE_URL!);
  const admin = new Pool({ connectionString: url.href });
  const schema = "taskroute_discovery_test_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  t.after(() => admin.end());
  url.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = url.href;
  process.env.TASKROUTE_FIRECRAWL_API_KEY = "test-fixture-key";
  process.env.TASKROUTE_DISCOVERY_EXTERNAL_PER_DAY = "2";
  process.env.ORDER_ACCESS_SECRET = "discovery-test-order-token-secret";
  const request = (address: string) => new Request("https://localhost/api/discovery",
    { headers: { "x-vercel-forwarded-for": address } });
  delete process.env.VERCEL;
  assert.equal(await admitExternalDiscovery(request("192.0.2.20")), false);
  process.env.VERCEL = "1";
  assert.equal(await admitExternalDiscovery(request("192.0.2.20, 192.0.2.21")), false);
  const cluster = Array.from({ length: 4 }, (_, index) => request("2001:db8:1::" + (index + 1)));
  const admissions = await Promise.all(cluster.map(caller => admitExternalDiscovery(caller)));
  assert.equal(admissions.filter(Boolean).length, 1);
  assert.equal(await admitExternalDiscovery(request("192.0.2.20")), true);
  assert.equal(await admitExternalDiscovery(request("192.0.2.21")), false);
  const old = new Pool({ connectionString: url.href });
  try {
    await old.query("UPDATE taskroute_discovery_budget SET quota_day = (statement_timestamp() AT TIME ZONE 'UTC')::date - 1");
    await old.query("UPDATE taskroute_discovery_callers SET quota_day = (statement_timestamp() AT TIME ZONE 'UTC')::date - 1");
    assert.equal(await admitExternalDiscovery(cluster[0]), true);
    assert.equal(await admitExternalDiscovery(cluster[1]), false);
  } finally { await old.end(); }

  process.env.TASKROUTE_DISCOVERY_LLM_API_KEY = "test-model-key";
  process.env.TASKROUTE_DISCOVERY_LLM_MODEL = "test-intent-model";
  let modelCalls = 0;
  const fixtures = [
    { resource: "https://supplier.example/ocr", network: "hedera:mainnet" },
    { resource: "https://other.example/ocr", network: "hedera:mainnet" },
    { resource: "https://supplier.example/playground", network: "hedera:testnet" },
  ];
  const external = t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const hostname = new URL(String(target)).hostname;
    if (hostname === "api.openai.com") {
      modelCalls++;
      const sent = JSON.parse(String(init?.body));
      assert.doesNotMatch(sent.input, /supplier\.example/);
      return Response.json({ status: "completed", output: [{
        type: "message", content: [{ type: "output_text", text: '{"terms":["optical character recognition"]}' }],
      }] });
    }
    if (hostname.endsWith(".blocky402.com")) return Response.json({ pagination: { total: fixtures.length },
      items: fixtures.map(({ resource, network }) => ({
        resource, description: "Optical character recognition",
        accepts: [{ network, asset: "0.0.0", amount: "7" }],
      })),
    });
    return new Response(null, { status: 503 });
  });
  const response = await POST(new Request("https://localhost/api/discovery", { method: "POST",
    body: JSON.stringify({ query: "read scanned invoices from supplier.example", network: "hedera:mainnet", useAI: true, includeWeb: false }),
    headers: { "x-vercel-forwarded-for": "192.0.2.44" },
  }));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(modelCalls, 1);
  assert.equal(result.interpretation, "applied");
  assert.deepEqual(result.web, { state: "not_requested", leads: [] });
  assert.deepEqual(result.catalog.listings.map(({ endpoint }: { endpoint: string }) => endpoint), ["https://supplier.example/ocr"]);
  assert.equal(external.mock.calls.some(({ arguments: [target] }) =>
    /github|firecrawl/.test(new URL(String(target)).hostname)), false);
});
