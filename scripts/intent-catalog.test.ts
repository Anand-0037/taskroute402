import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogTaskQuery, searchCatalog } from "../server/catalog";
import { domainLookupClarification, splitLookupRequest, splitTaskCommands, mayNeedOrderBudget, requestKind, requestNetworkHint } from "../lib/request-kind";

test("extracts the purpose, provider host and network from supplier questions", () => {
  assert.deepEqual(catalogTaskQuery("Does 0xpay.fun have any paid APIs?"), { query: "0xpay.fun", csv: false });
  assert.deepEqual(catalogTaskQuery("Show x402 services for 0xpay.fun"), { query: "0xpay.fun", csv: false });
  assert.deepEqual(catalogTaskQuery("Does 0xpay.fun accept x402?"), { query: "0xpay.fun", csv: false });
  assert.deepEqual(catalogTaskQuery("Does 0xpay.fun provide inference endpoints on mainnet?"), { query: "0xpay.fun inference", csv: false });
  assert.deepEqual(catalogTaskQuery("Which suppliers offer speech to text on testnet?"), { query: "speech to text", csv: false });
  assert.deepEqual(catalogTaskQuery("Which paid providers offer web search?"), { query: "web search", csv: false });
  assert.deepEqual(catalogTaskQuery("Which APIs support transcription?"), { query: "transcription", csv: false });
  const speechAgents = "Find me three Hedera x402 agents that can generate speech and compare their prices";
  assert.equal(requestKind(speechAgents), "catalog");
  assert.equal(splitTaskCommands(speechAgents), null);
  assert.equal(splitLookupRequest(speechAgents), null);
  assert.deepEqual(catalogTaskQuery(speechAgents), { query: "speech", csv: false });
  assert.equal(mayNeedOrderBudget(speechAgents), false);
  assert.equal(requestNetworkHint("Which suppliers offer speech to text on testnet?"), "hedera:testnet");
});

test("a domain lookup asks for the intended outcome and preserves host and network in the suggestion", () => {
  for (const task of ["0xpay.fun", "Can you look up 0xpay.fun?", "Please check out https://0xpay.fun/docs on mainnet"]) {
    const clarification = domainLookupClarification(task);
    assert.ok(clarification?.message.includes("0xpay.fun"));
    assert.deepEqual(catalogTaskQuery(clarification!.alternatives[0].task), { query: "0xpay.fun", csv: false });
    assert.equal(requestNetworkHint(clarification!.alternatives[0].task), requestNetworkHint(task));
    assert.equal(catalogTaskQuery(task), null);
  }
  for (const task of ["Search the web for 0xpay.fun", "Research reviews of 0xpay.fun", "Look up 0xpay.fun and example.org",
    "Does 0xpay.fun have any paid APIs?", "Write a landing page for 0xpay.fun"]) {
    assert.equal(domainLookupClarification(task), null, task);
  }
});

test("keeps actual work and web research out of the directory", () => {
  for (const task of ["Search the web for 0xpay.fun", "Search online for news about x402 services on 0xpay.fun"]) {
    assert.equal(requestKind(task), "web-search", task);
  }
  for (const task of ["Create a website for 0xpay.fun", "Find flights using a paid API on testnet", "Do my taxes on mainnet",
    "What is x402?", "Explain how a bot can discover x402 services", "Build a bot to search an x402 directory", "Which suppliers offer office chairs?", "Write API documentation for 0xpay.fun", "Pay the API at example.org",
    "Find the price of milk at example.org/x402/testnet/paid/apis"]) {
    assert.equal(catalogTaskQuery(task), null, task);
  }
});

test("treats writing orders and market pairs consistently with the budget field", () => {
  for (const task of ["BTC/USD", "BTC price", "What is bitcoin worth?", "Write a poem about the ocean."]) {
    assert.equal(mayNeedOrderBudget(task), true, task);
  }
  const task = "Write a poem about testnet and mainnet.";
  assert.equal(requestKind(task), "order");
  assert.equal(requestNetworkHint(task), undefined);
  assert.equal(splitLookupRequest(task), null);
});

test("searches existing listings for the matching speech direction and never fetches the supplied domain", async context => {
  const hosts: string[] = [];
  context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
    const url = new URL(String(target));
    hosts.push(url.hostname);
    if (url.hostname !== "api.testnet.blocky402.com") return new Response(null, { status: 503 });
    return Response.json({ pagination: { total: 3 }, items: [
      { resource: "https://audio.example.org/decode", description: "STT" },
      { resource: "https://audio.example.org/speak", description: "text-to-speech" },
      { resource: "https://unrelated.org/listing", description: "speech-to-text" },
    ].map(entry => ({ ...entry, accepts: [{ network: "hedera:testnet", asset: "0.0.0", amount: "1" }] })) });
  });
  const query = catalogTaskQuery("Does audio.example.org offer speech to text APIs on testnet?");
  assert.ok(query);
  const result = await searchCatalog("hedera:testnet", query.query);
  assert.deepEqual(result.listings.map(listing => listing.endpoint), ["https://audio.example.org/decode"]);
  assert.ok(hosts.includes("api.testnet.blocky402.com"));
  assert.ok(!hosts.includes("audio.example.org"));
});
