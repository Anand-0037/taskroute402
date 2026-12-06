import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { interpretDiscoveryQuery } from "../server/discovery-intent";

function setProvider(t: TestContext, key?: string, model?: string) {
  const values = { TASKROUTE_DISCOVERY_LLM_API_KEY: key, TASKROUTE_DISCOVERY_LLM_MODEL: model };
  const originals = Object.keys(values).map(name => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of originals) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

const reply = (text: string, status = "completed") => Response.json({
  status,
  output: [
    { type: "reasoning" },
    { type: "message", content: [{ type: "output_text", text }] },
  ],
});

test("keeps local search working without complete external configuration", async t => {
  setProvider(t, "unused-test-key");
  t.mock.method(globalThis, "fetch", () => assert.fail("No model request expected"));
  assert.deepEqual(await interpretDiscoveryQuery("  meeting transcription "), {
    terms: ["meeting transcription"], interpreted: false,
  });
  assert.deepEqual(await interpretDiscoveryQuery(" "), { terms: [], interpreted: false });
});

test("uses the configured model to propose bounded search phrases without tools", async t => {
  setProvider(t, "test-key", "some-model");
  const mockFetch = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer test-key");
    assert.ok(options.signal);
    const body = JSON.parse(String(options.body));
    assert.equal(body.model, "some-model");
    assert.equal(body.input, "turn a recording into words");
    assert.equal(body.store, false);
    assert.equal(body.text.format.type, "json_schema");
    assert.equal(body.text.format.strict, true);
    assert.equal(body.tools, undefined);
    return reply('{"terms":["Speech to text","speech  to text","Audio transcription"]}');
  });
  assert.deepEqual(await interpretDiscoveryQuery("turn a recording into words"), {
    terms: ["speech to text", "audio transcription"], interpreted: true,
  });
  assert.equal(mockFetch.mock.callCount(), 1);
});

test("keeps queries containing possible credentials or destinations local", async t => {
  setProvider(t, "test-key", "some-model");
  t.mock.method(globalThis, "fetch", () => assert.fail("Sensitive or unbounded query must remain local"));
  for (const query of [
    "private transcript at https://company.example.com/report",
    "email alice@example.com about TTS",
    "process sk-proj-fakefakefake token",
    "speech to text\nAuthorization: private",
    "web search " + "z".repeat(241),
  ]) {
    assert.equal((await interpretDiscoveryQuery(query)).interpreted, false);
  }
});

test("falls back when model output can’t be used or the provider fails", async t => {
  setProvider(t, "test-key", "some-model");
  const responses = [
    reply('{"terms":["https://bad.example.com"]}'),
    reply('{"terms":["sk-fakefakefakefake"]}'),
    reply('{"terms":["one","two","three","four","five"]}'),
    reply('{"terms":["' + "x".repeat(61) + '"]}'),
    reply('{"terms":["speech to text"]}', "incomplete"),
    reply("malformed"),
    Response.json({ error: "rate limit" }, { status: 429 }),
    new Response("oversized", { headers: { "content-type": "text/html" } }),
  ];
  t.mock.method(globalThis, "fetch", async () => {
    const next = responses.shift();
    if (!next) throw Error("offline");
    return next;
  });
  const count = responses.length + 1;
  for (let i = 0; i < count; i++) {
    assert.deepEqual(await interpretDiscoveryQuery("audio transcription"), { terms: ["audio transcription"], interpreted: false });
  }
});
