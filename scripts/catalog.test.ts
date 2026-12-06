import assert from "node:assert/strict";
import { test } from "node:test";
import { quoteRequest } from "../server/quotes";

test("returns the requested catalog CSV without an order, budget, or payment", async context => {
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (!String(url).includes("blocky402.com")) return new Response(null, { status: 503 });
    requests.push(String(url));
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    return Response.json({
      pagination: { total: 3 },
      items: [
        { resource: "https://example.org/test", description: ' =HYPERLINK("https://example.org")',
          accepts: [{ network: "hedera:testnet", asset: "0.0.0", amount: "100" }] },
        { resource: "https://example.org/main", accepts: [{ network: "hedera:mainnet", asset: "0.0.0", amount: "10" }] },
        { resource: "http://localhost/test", accepts: [{ network: "hedera:testnet", asset: "0.0.0", amount: "100" }] },
      ],
    });
  });
  const response = await quoteRequest({ task: "List x four zero two endpoints that accept testnet payment as a CSV." });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.kind, "catalog");
  assert.equal(result.offers, 1);
  assert.equal(result.quote, undefined);
  assert.equal(result.csv.split("\r\n").length, 3);
  assert.match(result.csv, /https:\/\/example\.org\/test/);
  assert.match(result.csv, /"'=HYPERLINK/);
  assert.doesNotMatch(result.csv, /example\.org\/main|localhost/);
  assert.deepEqual(requests, ["https://api.testnet.blocky402.com/discovery/resources?limit=100&offset=0&network=hedera%3Atestnet"]);
});

test("uses only the mainnet directory and includes only mainnet listings", async (context) => {
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    requests.push(String(url));
    if (!String(url).includes("blocky402.com")) return new Response(null, { status: 503 });
    return Response.json({
      pagination: { total: 1 },
      items: [{ resource: "https://example.org/both", accepts: [
        { network: "hedera:mainnet", asset: "0.0.0", amount: "7" },
        { network: "hedera:testnet", asset: "0.0.0", amount: "9" },
      ] }],
    });
  });
  const result = await (await quoteRequest({ network: "hedera:mainnet", task: "Export x402 directory as CSV" })).json();
  assert.equal(result.kind, "catalog");
  assert.equal(result.network, "hedera:mainnet");
  assert.equal(result.offers, 1);
  assert.doesNotMatch(result.csv, /hedera:testnet/);
  assert.equal(requests[0], "https://api.blocky402.com/discovery/resources?limit=100&offset=0&network=hedera%3Amainnet");
  assert.equal(requests.some(url => /(testnet|spread-agent)/.test(url)), false);
});

test("does not route a mainnet market snapshot to testnet checkout", async (context) => {
  const fetcher = context.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected network request"); });
  const blocked = await (await quoteRequest({ network: "hedera:mainnet", task: "Get ETH/USD market snapshot", maxPrice: "1", deadline: "asap" })).json();
  const mismatch = await quoteRequest({ network: "hedera:mainnet", task: "Export testnet x402 directory as CSV" });
  assert.equal(blocked.kind, "unavailable");
  assert.equal(blocked.quote, undefined);
  assert.equal(mismatch.status, 400);
  assert.equal(fetcher.mock.callCount(), 0);
});

test("fetches the fee rate from the selected Mirror Node and rejects expired rates", async (context) => {
  const request = context.mock.method(globalThis, "fetch", async () => Response.json({
    current_rate: { cent_equivalent: 45, hbar_equivalent: 10, expiration_time: Math.floor(Date.now() / 1000) + 60 },
  }));
  const task = "Show the Hedera network exchange rate";
  const result = await (await quoteRequest({ network: "hedera:mainnet", task })).json();
  assert.equal(result.kind, "exchange-rate");
  assert.equal(result.usdPerHbar, "0.04500000");
  assert.equal(request.mock.calls[0].arguments[0], "https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate");
  request.mock.mockImplementation(async () => Response.json({
    current_rate: { cent_equivalent: 45, hbar_equivalent: 10, expiration_time: 123 },
  }));
  const expired = await quoteRequest({ network: "hedera:testnet", task });
  assert.equal(expired.status, 503);
  assert.equal(request.mock.calls[1].arguments[0], "https://testnet.mirrornode.hedera.com/api/v1/network/exchangerate");
});


test("searches the selected directory while excluding mismatched networks and unsafe endpoints", async context => {
  const { GET } = await import("../app/api/catalog/route");
  const fetcher = context.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    if (!String(url).includes("blocky402.com")) return new Response(null, { status: 503 });
    assert.equal(String(url), "https://api.blocky402.com/discovery/resources?limit=100&offset=0&network=hedera%3Amainnet");
    return Response.json({
      pagination: { total: 3 },
      items: [
        { resource: "https://example.org/feed", description: "BTC market price", accepts: [
          { network: "hedera:testnet", asset: "0.0.0", amount: "100" },
          { network: "hedera:mainnet", asset: "0.0.0", amount: "200" },
        ] },
        { resource: "https://example.org/text", description: "OCR", accepts: [
          { network: "hedera:mainnet", asset: "0.0.0", amount: "300" },
        ] },
        { resource: "https://username:password@example.org/feed", description: "BTC market price", accepts: [
          { network: "hedera:mainnet", asset: "0.0.0", amount: "100" },
        ] },
      ],
    });
  });
  const input = new Request("http://localhost/api/catalog?network=hedera:mainnet&q=BTC+price");
  const response = await GET(input);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.paymentRequired, false);
  assert.equal(data.listings[0].method, "");
  assert.equal(data.listings[0].requestExample, undefined);
  assert.deepEqual(data.listings.map(({ endpoint, network, amountAtomic }: Record<string, string>) =>
    ({ endpoint, network, amountAtomic })),
  [{ endpoint: "https://example.org/feed", network: "hedera:mainnet", amountAtomic: "200" }]);
  assert.equal(String(fetcher.mock.calls[0].arguments[0]), "https://api.blocky402.com/discovery/resources?limit=100&offset=0&network=hedera%3Amainnet");
  assert.equal((await GET(new Request("http://localhost/api/catalog?network=ethereum"))).status, 400);
  assert.equal(fetcher.mock.callCount(), 7);
});

test("combines source evidence, skips mismatched offers, and confirms a live quote without payment", async context => {
  const rhizo = "https://api.rhizo.reza.dev/v1/chat/completions";
  const accepts = { network: "hedera:testnet", asset: "0.0.0", amount: "7", payTo: "0.0.123", scheme: "exact" };
  context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(target));
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    if (url.hostname === "api.testnet.blocky402.com") return Response.json({
      pagination: { total: 1, offset: 0 },
      items: [{ resource: rhizo, description: "Chat", accepts: [{ ...accepts, amount: "8" }],
        extensions: { bazaar: { info: { input: { method: "POST" } } } } }],
    });
    if (url.href === rhizo) return new Response(null, { status: 402, headers: {
      "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts: [accepts, { ...accepts, network: "hedera:mainnet" }],
        resource: { url: rhizo } })).toString("base64"),
    } });
    if (url.hostname === "spread-agent.vercel.app") return Response.json({
      name: "Spread", description: "Volatility regime", services: [
        { name: "x402", endpoint: "https://spread-agent.vercel.app/signal/regime",
          network: "hedera:testnet", asset: "HBAR", amount: "10" },
        { name: "x402", endpoint: "https://example.org/injected", network: "hedera:testnet", asset: "HBAR", amount: "10" },
      ],
    });
    return new Response(null, { status: 503 });
  });
  const search = await (await quoteRequest({ task: "Find x402 endpoints for LLM inference", network: "hedera:testnet" })).json();
  assert.equal(search.kind, "catalog-search");
  assert.equal(search.offers, 1);
  assert.equal(search.quote, undefined);
  assert.equal(search.partial, true);
  assert.equal(search.listings[0].amountAtomic, "7");
  assert.equal(search.listings[0].priceEvidence, "live-challenge");
  assert.equal(search.listings[0].requestExample.method, "POST");
  assert.equal(JSON.parse(search.listings[0].requestExample.body).model, "nvidia/nemotron-3-super-120b");
  assert.deepEqual(search.listings[0].sources.map((source: { name: string }) => source.name), ["Blocky402", "Rhizo chat quote"]);
  const spread = await (await quoteRequest({ task: "Find x402 volatility services", network: "hedera:testnet" })).json();
  assert.equal(spread.offers, 1);
  assert.equal(spread.listings[0].priceEvidence, "operator-manifest");
  assert.equal(spread.listings[0].method, "GET");
  assert.deepEqual(spread.listings[0].requestExample, { method: "GET" });
});

test("scopes a domain search to its hosts and the selected Hedera network without probing it", async context => {
  const fetcher = context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
    const source = new URL(String(target));
    if (!source.hostname.endsWith(".blocky402.com")) return new Response(null, { status: 503 });
    const endpoints = [
      ["https://api.0xpay.fun/test", "hedera:testnet"],
      ["https://0xpay.fun/live", "hedera:mainnet"],
      ["https://api.0xpay.fun.evil.example/test", "hedera:testnet"],
      ["https://example.org/other", "hedera:mainnet"],
    ];
    const items = endpoints.map(([resource, network]) => ({
      resource, description: "0xpay.fun inference",
      accepts: [{ network, asset: "0.0.0", amount: "7" }],
    }));
    return Response.json({ pagination: { total: items.length }, items });
  });

  const task = "Search the web for x402 services at https://0xpay.fun/docs";
  const testnet = await (await quoteRequest({ task, network: "hedera:testnet" })).json();
  assert.equal(testnet.query, "0xpay.fun");
  assert.deepEqual(testnet.listings.map(({ endpoint }: { endpoint: string }) => endpoint), ["https://api.0xpay.fun/test"]);
  const mainnet = await (await quoteRequest({ task, network: "hedera:mainnet" })).json();
  assert.deepEqual(mainnet.listings.map(({ endpoint }: { endpoint: string }) => endpoint), ["https://0xpay.fun/live"]);
  assert.equal(mainnet.quote, undefined);

  const { GET } = await import("../app/api/catalog/route");
  const api = await (await GET(new Request("http://localhost/api/catalog?network=hedera:mainnet&q=0xpay.fun"))).json();
  assert.equal(api.paymentRequired, false);
  assert.equal(api.listings.length, 1);
  assert.equal(fetcher.mock.calls.some(call => new URL(String(call.arguments[0])).hostname.endsWith("0xpay.fun")), false);
});

test("returns indexed same-network leads inside the original unfulfillable request without starting checkout", async context => {
  const privateDomain = "private-brief.example";
  const fetcher = context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(target));
    assert.doesNotMatch(url.href + String(init?.body ?? ""), new RegExp(privateDomain));
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    if (!["api.blocky402.com", "api.testnet.blocky402.com"].includes(url.hostname)) {
      assert.ok(["facilitator.amnt.io", "spread-agent.vercel.app"].includes(url.hostname), url.href);
      return new Response(null, { status: 503 });
    }
    const items = ["hedera:testnet", "hedera:mainnet"].flatMap(network => [
      { resource: "https://search.example/" + network, description: "Web search service",
        accepts: [{ network, asset: "0.0.0", amount: "7" }] },
      { resource: "https://video.example/" + network, description: "UGC video generation",
        accepts: [{ network, asset: "0.0.0", amount: "8" }] },
      { resource: "https://pdf.example/" + network, description: "Compress PDF files",
        accepts: [{ network, asset: "0.0.0", amount: "9" }] },
    ]);
    return Response.json({ pagination: { total: items.length }, items });
  });
  for (const network of ["hedera:testnet", "hedera:mainnet"]) {
    const response = await quoteRequest({ task: "Search the web for " + privateDomain + " using x402", network,
      maxPrice: "1", deadline: "hour" });
    const result = await response.json();
    assert.match(result.message, /cannot complete a general web search/);
    assert.equal(result.quote, undefined);
    assert.equal(response.headers.has("payment-required"), false);
    assert.equal(result.supplierDiscovery.network, network);
    assert.deepEqual(result.supplierDiscovery.steps[0].listings.map((item: { endpoint: string }) => item.endpoint),
      ["https://search.example/" + network]);
  }
  const generic = await (await quoteRequest({ task: "Compress a PDF." })).json();
  assert.equal(generic.kind, "unavailable");
  assert.equal(generic.quote, undefined);
  assert.equal(generic.supplierDiscovery.steps[0].query, "Requested work");
  assert.deepEqual(generic.supplierDiscovery.steps[0].listings.map((item: { endpoint: string }) => item.endpoint),
    ["https://pdf.example/hedera:testnet"]);
  assert.ok(fetcher.mock.callCount() > 0);
  // Indexed discovery never contacts the listed suppliers.
  assert.equal(fetcher.mock.calls.some(call => ["video.example", "search.example", "pdf.example", privateDomain, "api.x402video.com", "api.rhizo.reza.dev"].includes(
    new URL(String(call.arguments[0])).hostname)), false);
  // A big job returns a multi-agent plan. Live prices use fixed public samples; the brief never leaves TaskRoute
  // (the fetch mock above rejects any URL or body containing the private domain).
  const videoResponse = await quoteRequest({ task: "Create a UGC video with captions for " + privateDomain });
  const video = await videoResponse.json();
  assert.equal(video.kind, "job-plan");
  assert.equal(video.quote, undefined);
  assert.equal(videoResponse.headers.has("payment-required"), false);
  assert.equal(fetcher.mock.calls.some(call => new URL(String(call.arguments[0])).hostname === privateDomain), false);
});

test("stops repeated catalog pages and preserves earlier findings", async context => {
  let pages = 0;
  context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
    const url = new URL(String(target));
    if (url.hostname !== "api.blocky402.com") return new Response(null, { status: 503 });
    pages++;
    return Response.json({
      pagination: { total: 2000 }, items: [{ resource: "https://example.org/tts",
        description: "Text-to-speech", accepts: [{ network: "hedera:mainnet", asset: "0.0.0", amount: "1" }] }],
    });
  });
  const { searchCatalog } = await import("../server/catalog");
  const result = await searchCatalog("hedera:mainnet", "speech");
  assert.equal(pages, 2);
  assert.equal(result.sources[0].status, "partial");
  assert.equal(result.listings.length, 1);
});
