import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { searchDiscoveryWeb } from "../server/discovery-web";

function configureFirecrawl(context: TestContext) {
  const original = process.env.TASKROUTE_FIRECRAWL_API_KEY;
  process.env.TASKROUTE_FIRECRAWL_API_KEY = "test-fixture";
  context.after(() => {
    if (original === undefined) delete process.env.TASKROUTE_FIRECRAWL_API_KEY;
    else process.env.TASKROUTE_FIRECRAWL_API_KEY = original;
  });
}

test("searches GitHub with ordinary keywords for the selected network unless Firecrawl is authorized", async context => {
  configureFirecrawl(context);
  const fetcher = context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(target));
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(url.pathname, "/search/repositories");
    assert.equal(url.searchParams.get("q"), "x402 hedera mainnet chat site github.com in:readme archived:false");
    assert.equal(url.searchParams.get("per_page"), "5");
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    return Response.json({ items: [
      { full_name: "taskroute/hedera-chat", description: " An x402  chat route. ", html_url: "https://ignored.example/" },
      { full_name: "TASKROUTE/hedera-chat" }, { full_name: "../private" }, { full_name: "taskroute/private", private: true },
    ] });
  });
  assert.deepEqual(await searchDiscoveryWeb("Find chat x402 providers site:github.com", "hedera:mainnet"), {
    state: "available", provider: "github",
    leads: [{ url: "https://github.com/taskroute/hedera-chat", title: "taskroute/hedera-chat", description: "An x402 chat route." }],
  });
  assert.equal(fetcher.mock.callCount(), 1);
});

test("uses bounded Firecrawl search with authorization and never probes the discovered links", async context => {
  configureFirecrawl(context);
  const fetcher = context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(target, "https://api.firecrawl.dev/v2/search");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-fixture");
    const input = JSON.parse(String(init?.body));
    assert.equal(input.query, '"Hedera" "x402" testnet chat');
    assert.equal(input.limit, 5);
    assert.equal(input.scrapeOptions, undefined);
    return Response.json({ success: true, data: { web: [
      { url: "https://example.org/chat#docs", title: "Chat", description: "Public docs.", markdown: "ignored" },
      { url: "https://example.org/chat", title: "Duplicate" },
      { url: "data:text/html,example" }, { url: "https://127.0.0.1/" }, { url: "https://dashboard.internal/chat" },
      { url: "https://user:pass@example.org/" },
    ] } });
  });
  assert.deepEqual(await searchDiscoveryWeb("chat", "hedera:testnet", true), {
    state: "available", provider: "firecrawl",
    leads: [{ url: "https://example.org/chat", title: "Chat", description: "Public docs." }],
  });
  assert.equal(fetcher.mock.callCount(), 1);
});

test("falls back to public GitHub when the configured Firecrawl lookup fails", async context => {
  configureFirecrawl(context);
  const origins: string[] = [];
  context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
    const origin = new URL(String(target)).origin;
    origins.push(origin);
    if (origin === "https://api.firecrawl.dev") return new Response("credit limit", { status: 402 });
    return Response.json({ items: [] });
  });
  assert.deepEqual(await searchDiscoveryWeb("chat", "hedera:testnet", true), {
    state: "available", provider: "github", leads: [],
  });
  assert.deepEqual(origins, ["https://api.firecrawl.dev", "https://api.github.com"]);
});

test("distinguishes malformed or oversized provider responses from an empty search", async context => {
  context.mock.method(globalThis, "fetch", async () => new Response("x".repeat(66 * 1024)));
  assert.deepEqual(await searchDiscoveryWeb("chat", "hedera:testnet"), {
    state: "unavailable", provider: "github", leads: [],
  });
});

test("excludes generic lists and labels an explicit Base lead separately", async context => {
  context.mock.method(globalThis, "fetch", async () => Response.json({ items: [
    { full_name: "example/awesome-vibe-coded-apps", description: "A list of tools for UGC and x402" },
    { full_name: "example/ugc-video-api", description: "x402 UGC video generation API on Base mainnet" },
    { full_name: "example/unrelated", description: "x402 tools for Hedera" },
  ] }));
  const result = await searchDiscoveryWeb("ugc creation x402 endpoints", "hedera:testnet");
  assert.deepEqual(result.leads, [{ url: "https://github.com/example/ugc-video-api", title: "example/ugc-video-api",
    description: "x402 UGC video generation API on Base mainnet",
    networkHint: "Base (separate network; page claim unverified)" }]);
});
