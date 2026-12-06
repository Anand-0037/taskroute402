import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { refreshSupplierQuote, selectSupplierRoute } from "../server/supplier-routing";
import { vouchAsset, vouchRecipient } from "../server/vouch";
import { supplierAsset, supplierPayTo } from "../server/worker-supplier";

const oracle7 = "https://oracle7-production.up.railway.app";
const vouch = "https://usevouch.fly.dev/v1/price";
const seller = "0.0.12345";
const feePayer = "0.0.7162784";

function offer(url: string, asset: string, payTo: string, amount: string) {
  return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
    x402Version: 2, resource: { url, mimeType: "application/json" },
    accepts: [{ network: "hedera:testnet", scheme: "exact", asset, payTo, amount,
      maxTimeoutSeconds: 120, extra: { feePayer } }],
  }) } });
}

function setup(context: TestContext) {
  const previous = process.env.TASKROUTE_VOUCH_FALLBACK;
  context.after(() => {
    if (previous === undefined) delete process.env.TASKROUTE_VOUCH_FALLBACK;
    else process.env.TASKROUTE_VOUCH_FALLBACK = previous;
  });
  const conditions = { oraclePrice: "1000000", vouchPrice: "4000", vouchBalance: 4000, rateCents: 100, oracleAvailable: true, vouchAvailable: true };
  const network = context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    const url = String(input);
    if (url.startsWith(oracle7 + "/quote/")) {
      return conditions.oracleAvailable ? offer(oracle7 + "/quote/:pair", supplierAsset, supplierPayTo, conditions.oraclePrice) : new Response(null, { status: 410 });
    }
    if (url === vouch + "?pair=BTC-USD") {
      return conditions.vouchAvailable ? offer(vouch, vouchAsset, vouchRecipient, conditions.vouchPrice) : new Response(null, { status: 410 });
    }
    if (url === "https://testnet.mirrornode.hedera.com/api/v1/network/exchangerate") {
      return Response.json({ current_rate: { cent_equivalent: conditions.rateCents, hbar_equivalent: 1,
        expiration_time: Math.floor(Date.now() / 1000) + 20 } });
    }
    if (url === "https://testnet.mirrornode.hedera.com/api/v1/accounts/" + seller + "/tokens?token.id=" + vouchAsset) {
      return Response.json({ tokens: [{ token_id: vouchAsset, balance: conditions.vouchBalance }] });
    }
    throw Error("Unexpected request");
  });
  return { conditions, network };
}

test("qualifies Vouch only for explicitly enabled BTC and ranks actual approved quote estimates", async context => {
  const { conditions, network } = setup(context);
  delete process.env.TASKROUTE_VOUCH_FALLBACK;
  assert.equal((await selectSupplierRoute("BTC-USD", { seller })).selected?.provider, "oracle7");
  process.env.TASKROUTE_VOUCH_FALLBACK = "true";
  assert.equal((await selectSupplierRoute("ETH-USD", { seller })).selected?.provider, "oracle7");
  assert.equal(network.mock.callCount(), 2);
  const ranked = await selectSupplierRoute("BTC-USD", { seller });
  assert.equal(ranked.selected?.provider, "vouch");
  assert.equal(ranked.decision.selected, "vouch");
  assert.deepEqual(ranked.decision.candidates, [
    { provider: "oracle7", status: "eligible", amount: "1000000", asset: supplierAsset, costTinybars: "1000000" },
    { provider: "vouch", status: "eligible", amount: "4000", asset: vouchAsset, costTinybars: "440000" },
  ]);

  conditions.rateCents = 44;
  assert.equal((await selectSupplierRoute("BTC-USD", { seller })).selected?.provider, "oracle7", "prefer the primary route at equal cost");
  conditions.rateCents = 30;
  assert.equal((await selectSupplierRoute("BTC-USD", { seller })).selected?.provider, "oracle7");
});

test("an unsigned route can be declined even when another operator returned a price", async context => {
  const { conditions } = setup(context);
  process.env.TASKROUTE_VOUCH_FALLBACK = "true";
  conditions.vouchBalance = 3999;
  const underfunded = await selectSupplierRoute("BTC-USD", { seller });
  assert.equal(underfunded.selected?.provider, "oracle7");
  assert.equal(underfunded.decision.candidates[1].status, "insufficient-balance");

  conditions.oracleAvailable = false;
  const refused = await selectSupplierRoute("BTC-USD", { seller });
  assert.equal(refused.selected, null);
  assert.equal(refused.decision.candidates[0].status, "unavailable");

  conditions.vouchBalance = 4000;
  assert.equal((await selectSupplierRoute("BTC-USD", { seller })).selected?.provider, "vouch");

  conditions.oracleAvailable = true;
  const reserved = await selectSupplierRoute("BTC-USD", {
    seller, vouchCapacity: async (account, amount) => {
      assert.equal(account, seller);
      assert.equal(amount, 4000n);
      return false;
    },
  });
  assert.equal(reserved.selected?.provider, "oracle7");
  assert.equal(reserved.decision.candidates[1].status, "insufficient-balance");
});

test("re-checks only the pinned route and enforces both token and estimated HBAR limits", async context => {
  const { network } = setup(context);
  await assert.rejects(refreshSupplierQuote("vouch", "ETH-USD", "1000000", "4000"), /does not support/);
  await assert.rejects(refreshSupplierQuote("vouch", "BTC-USD", "1000000"), /spend cap/);
  assert.equal(network.mock.callCount(), 0);
  await assert.rejects(refreshSupplierQuote("vouch", "BTC-USD", "1000000", "3999"), /approved test USDC terms/);
  await assert.rejects(refreshSupplierQuote("vouch", "BTC-USD", "439999", "4000"), /exceeds the saved order budget/);
  const verified = await refreshSupplierQuote("vouch", "BTC-USD", "440000", "4000");
  assert.equal(verified.amount, "4000");
  assert.equal(network.mock.calls.some(call => String(call.arguments[0]).startsWith(oracle7)), false);
});