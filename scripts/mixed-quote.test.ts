import assert from "node:assert/strict";
import { test } from "node:test";
import { mixedLookupsMatch, readMixedLookups } from "../lib/mixed-work";
import { planMixedWork } from "../server/mixed-work";
import { quoteRequest } from "../server/quotes";
import { rhizoFeePayer, rhizoPayTo, rhizoProbe } from "../server/rhizo";

const task = "Show the Hedera network fee conversion; write a short welcome note.";

test("one supported paid step can share its quote with independent read-only lookups", async t => {
  const oldFlag = process.env.TASKROUTE_RHIZO_TESTNET;
  const oldSeller = process.env.HEDERA_SELLER_ACCOUNT_ID;
  process.env.TASKROUTE_RHIZO_TESTNET = "true";
  delete process.env.HEDERA_SELLER_ACCOUNT_ID;
  t.after(() => {
    if (oldFlag === undefined) delete process.env.TASKROUTE_RHIZO_TESTNET; else process.env.TASKROUTE_RHIZO_TESTNET = oldFlag;
    if (oldSeller === undefined) delete process.env.HEDERA_SELLER_ACCOUNT_ID; else process.env.HEDERA_SELLER_ACCOUNT_ID = oldSeller;
  });
  const url = "https://api.rhizo.reza.dev/v1/chat/completions";
  const provider = t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(target), url);
    assert.equal(JSON.parse(String(init?.body)).messages[0].content, rhizoProbe);
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
      x402Version: 2, resource: { url, mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "1000000",
        payTo: rhizoPayTo, maxTimeoutSeconds: 300, extra: { feePayer: rhizoFeePayer } }],
    }) } });
  });
  const plan = planMixedWork(task);
  assert.equal(plan?.kind, "ready");
  if (plan?.kind === "ready") assert.deepEqual(plan.lookups, [{ kind: "exchange-rate" }]);
  const before = await (await quoteRequest({ task, network: "hedera:mainnet" })).json();
  assert.equal(before.requiresTestnetConfirmation, true);
  const named = await (await quoteRequest({ task: task.replace("conversion", "conversion on Mainnet"),
    network: "hedera:mainnet", confirmTestnet: true })).json();
  assert.equal(named.kind, "unavailable");
  assert.equal(named.quote, undefined);
  const freeOnly = await (await quoteRequest({ task: task.replace("note.", "note for free.") })).json();
  assert.equal(freeOnly.kind, "unavailable");
  assert.equal(freeOnly.quote, undefined);
  assert.equal(provider.mock.callCount(), 0);

  const preview = await (await quoteRequest({ task, network: "hedera:mainnet", confirmTestnet: true })).json();
  assert.equal(preview.capabilityId, "mixed-work");
  assert.equal(preview.work.steps.length, 2);
  assert.equal(preview.estimatedTotal, "0.096");
  assert.equal(preview.quote, undefined);
  assert.equal(provider.mock.callCount(), 1, "A preview only requests the public supplier sample");

  const naturalTask = "Write a short welcome note and give me the Hedera network fee conversion";
  const natural = await (await quoteRequest({ task: naturalTask })).json();
  assert.equal(natural.kind, "matched");
  assert.equal(natural.capabilityId, "mixed-work");
  assert.deepEqual(natural.work.steps, ["Write a short welcome note", "give me the Hedera network fee conversion"]);
  assert.equal(natural.estimatedTotal, "0.096");
  assert.equal(natural.quote, undefined);
  assert.equal(provider.mock.callCount(), 2);
});

test("lookup evidence binds the order, network, fields, and catalog row count", () => {
  const plan = [{ kind: "exchange-rate" }, { kind: "catalog", query: "text" }];
  const rate = { network: "hedera:testnet", kind: "exchange-rate", usdPerHbar: "0.04800000",
    expiresAt: "2030-05-01T00:00:00Z", source: "https://testnet.mirrornode.hedera.com/api/v1/network/exchangerate" };
  const catalog = { kind: "catalog", network: "hedera:testnet", query: "text",
    partial: true, offers: 1, csv: "endpoint,method,network,asset,amount_atomic\r\nexample,GET,hedera:testnet,0.0.0,100\r\n" };
  assert.equal(mixedLookupsMatch(plan, [rate, catalog]), true);
  assert.equal(mixedLookupsMatch(plan, [catalog, rate]), false);
  assert.equal(mixedLookupsMatch(plan, [rate, { ...catalog, query: "other" }]), false);
  assert.equal(mixedLookupsMatch(plan, [rate, { ...catalog, offers: 2 }]), false);
  assert.equal(mixedLookupsMatch(plan, [{ ...rate, network: "hedera:mainnet" }, catalog]), false);
  assert.equal(readMixedLookups([{ kind: "exchange-rate", url: "https://unknown.example" }]), null);
  assert.equal(readMixedLookups([{ kind: "exchange-rate" }, { kind: "exchange-rate" }]), null);
});

test("buyer can ask for a fee lookup with ordinary give me wording", () => {
  const plan = planMixedWork("Write a short welcome note and give me the Hedera network fee conversion");
  assert.equal(plan?.kind, "ready");
  if (plan?.kind !== "ready") return;
  assert.equal(plan.paidTask, "Write a short welcome note");
  assert.deepEqual(plan.lookups, [{ kind: "exchange-rate" }]);
});
