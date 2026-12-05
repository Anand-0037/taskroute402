import assert from "node:assert/strict";
import { test } from "node:test";
import { GET } from "../app/api/catalog/route";
import { catalogOrderLink, catalogResultLinks, type CatalogListing } from "../lib/catalog-listing";
import { catalogOrder } from "../server/catalog";
import { quoteRequest } from "../server/quotes";

const base = "https://taskroute.invalid";

test("the bounded preview, full listing and CSV use the same literal filter and network", async t => {
  const urls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
    const url = new URL(String(target));
    urls.push(url);
    if (url.hostname !== "api.testnet.blocky402.com") return new Response(null, { status: 503 });
    const items = Array.from({ length: 7 }, (_, index) => ({
      resource: "https://voice.example.org/speech/" + index,
      description: "speech to text",
      lastUpdated: "2025-05-03T08:00:00Z",
      accepts: [{ network: "hedera:testnet", asset: "0.0.0", amount: "1" }],
    }));
    items.push({ ...items[0], resource: "https://other.example.org/social", description: "social media" });
    return Response.json({ pagination: { total: items.length }, items });
  });
  const result = await (await quoteRequest({ task: "Which suppliers offer speech to text on testnet?" })).json();
  assert.equal(result.offers, 7);
  assert.equal(result.listings.length, 5);
  assert.equal(result.listings[0].reportedAt, "2025-05-03T08:00:00.000Z");
  assert.equal(result.listings[0].checkedAt, undefined);
  const links = catalogResultLinks(result.network, result.query);
  const full = new URL(links.full, base);
  const exported = new URL(links.csv, base);
  assert.equal(full.pathname, "/capabilities/x402-directory");
  for (const key of ["network", "q"]) assert.equal(full.searchParams.get(key), exported.searchParams.get(key));
  assert.equal(full.searchParams.get("q"), "speech to text");
  const csv = await GET(new Request(exported));
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-disposition")!, /attachment;.*hedera-testnet\.csv/);
  assert.equal(csv.headers.get("x-catalog-partial"), "true");
  const rows = (await csv.text()).trim().split("\r\n");
  assert.equal(rows.length, 8);
  assert.match(rows[0], /source_reported_at.*unsigned_402_checked_at/);
  assert.match(rows.join(" "), /\/speech\/6/);
  assert.ok(rows.every(row => !row.includes("other.example.org")));
  assert.ok(urls.every(url => url.hostname !== "voice.example.org"));
  const literal = new URL(catalogResultLinks("hedera:mainnet", "pay & trade#1 / docs").csv, base);
  assert.equal(literal.searchParams.get("q"), "pay & trade#1 / docs");
  assert.equal(literal.searchParams.get("network"), "hedera:mainnet");
});

test("CSV returns an error, rather than an empty download, when sources are unavailable or inputs invalid", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, {status: 503}));
  const unavailable = await GET(new Request(base + "/api/catalog?network=hedera:mainnet&format=csv"));
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("content-disposition"), null);
  assert.equal((await GET(new Request(base + "/api/catalog?format=html"))).status, 400);
  assert.equal((await GET(new Request(base + "/api/catalog?network=bad&format=csv"))).status, 400);
});

test("only exact supported testnet listings link to a new quote for the matching result", () => {
  const listing: CatalogListing = {
    endpoint: "https://oracle7-production.up.railway.app/quote/BTC-USD", method: "GET", network: "hedera:testnet",
    sponsoredTransfer: true, maxTimeoutSeconds: 60, mimeType: "application/json",
    asset: "0.0.0", amountAtomic: "1000000", payTo: "0.0.11716440", scheme: "exact",
    priceEvidence: "directory", description: "", sources: [],
  };
  const order = catalogOrder(listing);
  assert.deepEqual(order, { capability: "market-snapshot", pair: "BTC-USD" });
  const href = new URL(catalogOrderLink(order!), base);
  assert.equal(href.searchParams.get("pair"), "BTC-USD");
  assert.equal(href.searchParams.get("capability"), "market-snapshot");
  assert.equal(href.hash, "#request");
  for (const patch of [
    { endpoint: listing.endpoint + "?route=other" }, { endpoint: listing.endpoint + "/other" },
    { endpoint: listing.endpoint.replace(".up.", ".unrelated.up.") }, { endpoint: listing.endpoint.replace("BTC-USD","FOO-USD") },
    { network: "hedera:mainnet" as const }, { method: "" }, { method: "POST" }, { asset: "0.0.456" },
    { maxTimeoutSeconds: 121 }, { sponsoredTransfer: false }, { mimeType: undefined }, { payTo: "0.0.333" }, { scheme: "other" }, { amountAtomic: "0" }, { amountAtomic: "1000001" },
  ]) assert.equal(catalogOrder({ ...listing, ...patch }), undefined);
});

test("live price checks have their own observation time, and enabled chat routes require matched payment terms", async t => {
  const previous = process.env.TASKROUTE_RHIZO_TESTNET;
  try {
    process.env.TASKROUTE_RHIZO_TESTNET = "true";
    const endpoint = "https://api.rhizo.reza.dev/v1/chat/completions";
    t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => String(target) !== endpoint
      ? new Response(null, { status: 503 })
      : new Response(null, { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({
        x402Version: 2, resource: { url: endpoint, mimeType: "application/json" },
        accepts: [{ network: "hedera:testnet", asset: "0.0.0", scheme: "exact", payTo: "0.0.11716689", amount: "8", maxTimeoutSeconds: 300, extra: { feePayer: "0.0.7162784" } }],
      })).toString("base64") } }));
    const before = Date.now();
    const {listings} = await (await GET(new Request(base + "/api/catalog?network=hedera:testnet&q=inference"))).json();
    assert.equal(listings.length, 1);
    assert.equal(listings[0].priceEvidence, "live-challenge");
    assert.ok(Date.parse(listings[0].checkedAt) >= before && Date.parse(listings[0].checkedAt) <= Date.now());
    assert.equal(listings[0].reportedAt, undefined);
    assert.deepEqual(listings[0].order, { capability: "rhizo-chat" });
    assert.equal(catalogOrder({ ...listings[0], payTo: "0.0.99" }), undefined);
    process.env.TASKROUTE_RHIZO_TESTNET = "false";
    assert.equal(catalogOrder(listings[0]), undefined);
  } finally {
    if (previous === undefined) delete process.env.TASKROUTE_RHIZO_TESTNET;
    else process.env.TASKROUTE_RHIZO_TESTNET = previous;
  }
});
