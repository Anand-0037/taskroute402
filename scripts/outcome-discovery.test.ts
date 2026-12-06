import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { CapabilityNetwork } from "../lib/capabilities";
import type { CatalogListing } from "../lib/catalog-listing";
import { findOutcomeSuppliers } from "../server/outcome-discovery";

function listing(id: string, network: CapabilityNetwork = "hedera:testnet"): CatalogListing {
  return {
    endpoint: "https://supplier.example/" + id, method: "GET", network,
    asset: "0.0.0", amountAtomic: "1000000", description: "Listed media service",
    operator: "Example supplier", priceEvidence: "directory", priceSource: "Fixture directory", sources: [],
    order: { capability: "rhizo-chat" },
  };
}

function catalog(listings: CatalogListing[], available = true, partial = false) {
  return { listings, available, partial, observedAt: "2026-12-06T12:00:00Z", sources: [] };
}

test("matches video, captions and voiceover as separate public topics without sending buyer text", async () => {
  const calls: Array<readonly string[]> = [];
  const result = await findOutcomeSuppliers(
    "Create a UGC product video about private-example.com, add captions and a voiceover.", "hedera:testnet",
    async (network, terms) => {
      assert.equal(network, "hedera:testnet");
      assert(Array.isArray(terms));
      calls.push(terms);
      return catalog([listing("media")]);
    },
  );
  assert.deepEqual(result?.steps.map(step => step.query), ["video generation", "transcription", "text to speech"]);
  assert(!JSON.stringify(calls).includes("private-example"));
  assert.deepEqual(result?.steps[0].listings[0], {
    name: "Example supplier", description: "Listed media service", endpoint: "https://supplier.example/media",
    price: "0.01 test HBAR", source: "Advertised terms · Fixture directory",
  });
});

test("recognizes OCR, presentation, web search and images and bounds listings on the requested network", async () => {
  const result = await findOutcomeSuppliers(
    "OCR the scanned notes, search the web for background, create a presentation and generate an illustration.",
    "hedera:mainnet",
    async () => catalog([listing("testnet"), ...Array.from({ length: 5 }, (_, index) => listing(String(index), "hedera:mainnet"))]),
  );
  assert.equal(result?.state, "available");
  assert.equal(result.partial, false);
  assert.deepEqual(result.steps.map(step => step.query), ["OCR", "presentation", "web search", "image generation"]);
  assert(result.steps.every(step => step.offers === 5 && step.listings.length === 3));
  assert(!JSON.stringify(result).includes("/testnet"));
});

test("distinguishes a completed zero-result topic from unreachable and partial searches", async () => {
  const unavailable = await findOutcomeSuppliers("Create a video", "hedera:testnet", async () => catalog([], false));
  assert.deepEqual(unavailable, { network: "hedera:testnet", state: "unavailable", partial: false, steps: [] });

  const partial = await findOutcomeSuppliers("Create a video and add captions", "hedera:testnet", async (_network, terms) => {
    if (Array.isArray(terms) && terms.includes("transcription")) throw Error("catalog timeout");
    return catalog([]);
  });
  assert.deepEqual(partial, {
    network: "hedera:testnet", state: "available", partial: true,
    steps: [{ query: "video generation", offers: 0, listings: [] }],
  });
});

test("does not search for an unknown outcome and caps work for a long compound request", async () => {
  let calls = 0;
  const search = async () => { calls += 1; return catalog([]); };
  assert.equal(await findOutcomeSuppliers("Book venue", "hedera:testnet", search), undefined);
  const long = await findOutcomeSuppliers("Create a video with subtitles and voiceover, OCR an invoice, and make a presentation.", "hedera:testnet", search);
  assert.equal(calls, 4);
  assert.equal(long?.partial, true);
});

test("matches ordinary work outside the curated topics without echoing the request or creating a purchase", async () => {
  const cases = [
    ["Compress a PDF", "compress pdf"],
    ["Remove background from a photograph", "remove background photograph"],
  ];
  for (const [task, expected] of cases) {
    const result = await findOutcomeSuppliers(task, "hedera:testnet", async (network, terms) => {
      assert.equal(network, "hedera:testnet");
      assert.deepEqual(terms, [expected]);
      return catalog([listing("media")]);
    });
    assert.equal(result?.steps[0].query, "Requested work");
    assert.equal(result?.steps[0].offers, 1);
    assert(!JSON.stringify(result).includes(expected));
    assert(!JSON.stringify(result).includes("rhizo-chat"));
  }
});

test("does not search the dynamic fallback for destinations, credentials, prices, or trading actions", async () => {
  const search = async () => { throw Error("should not search"); };
  for (const task of [
    "Compress https://private.example/download", "Convert with an API key", "Review a private key",
    "Check BTC for a trade", "Review a price", "Remove authentication and then transfer funds",
  ]) {
    assert.equal(await findOutcomeSuppliers(task, "hedera:testnet", search), undefined);
  }
});

test("source media requests do not advertise media generation", async () => {
  const cases = [
    ["Transcribe this video and add captions", ["transcription"]],
    ["Extract text from a scanned image", ["OCR"]],
    ["Create a product video with captions", ["video generation", "transcription"]],
    ["Generate an illustration", ["image generation"]],
  ] as const;
  for (const [task, expected] of cases) {
    const result = await findOutcomeSuppliers(task, "hedera:testnet", async () => catalog([]));
    assert.deepEqual(result?.steps.map(step => step.query), expected);
  }
});
