import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogPrice, catalogUnsignedCommand } from "../lib/catalog-listing";
import { catalogTaskQuery } from "../server/catalog";

test("preserves search capability words and separates a customer's target site from a supplier host filter", () => {
  assert.deepEqual(catalogTaskQuery("Which endpoints accept x402 on Hedera testnet?"), { query: "", csv: false });
  assert.deepEqual(catalogTaskQuery("Export endpoints accepting x402 on Hedera mainnet in CSV format"), { query: "", csv: true });
  assert.deepEqual(catalogTaskQuery("Find web search x402 suppliers for 0xpay.fun"), { query: "web search", csv: false });
  assert.deepEqual(catalogTaskQuery("Search the web for x402 services at https://0xpay.fun/docs"), { query: "0xpay.fun", csv: false });
  assert.deepEqual(catalogTaskQuery("List voiceover x402 endpoints site:example.org as CSV"), { query: "example.org voiceover", csv: true });
});

test("renders known asset decimals exactly and does not infer metadata across Hedera networks", () => {
  assert.equal(catalogPrice({ network: "hedera:testnet", asset: "0.0.0", amountAtomic: "1000000" }), "0.01 test HBAR");
  assert.equal(catalogPrice({ network: "hedera:mainnet", asset: "0.0.0", amountAtomic: "1" }), "0.00000001 HBAR");
  assert.equal(catalogPrice({ network: "hedera:testnet", asset: "0.0.429274", amountAtomic: "3000" }), "0.003 test USDC");
  assert.equal(catalogPrice({ network: "hedera:mainnet", asset: "0.0.456858", amountAtomic: "100000000000000000000001" }),
    "100,000,000,000,000,000.000001 USDC");
  assert.equal(catalogPrice({ network: "hedera:mainnet", asset: "0.0.429274", amountAtomic: "3000" }), null);
});

test("creates an unsigned example only when its HTTP method and inputs have been supplied", () => {
  const endpoint = "https://example.org/path?q=literal%26query";
  assert.equal(catalogUnsignedCommand({ endpoint, method: "" }), null);
  assert.equal(catalogUnsignedCommand({ endpoint, method: "GET" }), null);
  assert.equal(catalogUnsignedCommand({ endpoint, method: "GET", requestExample: { method: "POST", body: "{}" } }), null);
  assert.equal(catalogUnsignedCommand({ endpoint: "http://example.org/path", method: "GET", requestExample: { method: "GET" } }), null);

  const simpleGet = catalogUnsignedCommand({ endpoint, method: "GET", requestExample: { method: "GET" } });
  assert.equal(simpleGet, "curl --disable --globoff --proto '=https' --include --max-time 15 -- '" + endpoint + "'");

  const post = catalogUnsignedCommand({ endpoint, method: "POST", requestExample: { method: "POST",
    body: JSON.stringify({ input: "It's only a quote." }) } });
  assert.ok(post?.includes("--header 'Content-Type: application/json'"));
  assert.ok(post?.includes("It'\"'\"'s only a quote."));
  assert.doesNotMatch(post!, /payment-signature|--location/i);
});
