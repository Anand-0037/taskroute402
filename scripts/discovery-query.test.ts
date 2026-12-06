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
});

test("a shared database admits only the configured number of paid searches concurrently", {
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
  const admissions = await Promise.all(Array.from({ length: 8 }, () => admitExternalDiscovery()));
  assert.equal(admissions.filter(Boolean).length, 2);
  const old = new Pool({ connectionString: url.href });
  try {
    await old.query("UPDATE taskroute_discovery_budget SET quota_day = (statement_timestamp() AT TIME ZONE 'UTC')::date - 1");
    assert.equal(await admitExternalDiscovery(), true);
  } finally { await old.end(); }
});
