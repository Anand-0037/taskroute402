import assert from "node:assert/strict";
import { test } from "node:test";
import { isTextDraft, passageTask } from "../lib/text-task";
import { explanationPrompt, mayNeedOrderBudget, requestKind, requestNetworkHint } from "../lib/request-kind";
import { quoteRequest } from "../server/quotes";
import { rhizoCommitment, rhizoFeePayer, rhizoPayTo, rhizoProbe, rhizoPrompt } from "../server/rhizo";
import { marketBriefPair } from "../server/market-brief";

test("writing jobs keep the original prompt and require a complete, supported text deliverable", () => {
  const draft = "Can you draft a short invitation for our mainnet meetup?";
  assert.equal(isTextDraft(draft), true);
  assert.equal(rhizoPrompt(draft), draft);
  assert.equal(requestNetworkHint(draft), undefined);
  assert.equal(mayNeedOrderBudget(draft), true);
  for (const task of ["Write a welcome email and send it", "Write a caption for the attached video", "Publish an invitation",
    "Draft a brief using the latest headlines", "Summarize this: https://example.com/news", "Make a video for our meetup"]) {
    assert.equal(rhizoPrompt(task), null, task);
  }
  const translate = "Translate this into Spanish: Welcome to our booth.";
  assert.equal(passageTask(translate)?.deliverable, "A short translation into Spanish");
  assert.equal(rhizoPrompt(translate), translate);
  assert.equal(rhizoCommitment(rhizoPrompt(translate)!), rhizoCommitment(translate));
});

test("vague or exact-length text requests ask for a usable brief before quoting", async () => {
  for (const task of ["A short text job", "Write a 90-word welcome message for new members."]) {
    const result = await (await quoteRequest({ task, network: "hedera:testnet" })).json();
    assert.equal(result.kind, "clarify", task);
    assert.equal(result.quote, undefined);
    assert.match(result.message, /text|word count/i);
  }
});

test("a brief request can name the desired output in everyday language", () => {
  assert.equal(marketBriefPair("Can you get me the current Bitcoin price and explain how to read it?"), "BTC-USD");
  assert.equal(marketBriefPair("A short Ethereum market brief"), "ETH-USD");
  assert.equal(marketBriefPair("Get a BTC/USD market brief and predict tomorrow’s price"), null);
});

test("before checkout the quote for a natural text request shares only the public probe with Rhizo", async t => {
  const previous = process.env.TASKROUTE_RHIZO_TESTNET;
  try {
    process.env.TASKROUTE_RHIZO_TESTNET = "true";
    const endpoint = "https://api.rhizo.reza.dev/v1/chat/completions";
    const calls = t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(url), endpoint);
      assert.equal(JSON.parse(String(init?.body)).messages[0].content, rhizoProbe);
      return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
        x402Version: 2, resource: { url: endpoint, mimeType: "application/json" },
        accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "10000", payTo: rhizoPayTo,
          maxTimeoutSeconds: 300, extra: { feePayer: rhizoFeePayer } }],
      }) } });
    });
    const missing = await (await quoteRequest({task: "Summarize this paragraph"})).json();
    assert.equal(missing.kind, "clarify");
    assert.match(missing.message, /paste/i);
    const question = "How does escrow work in a marketplace?";
    const mainnet = await (await quoteRequest({ task: question + " on Mainnet", maxPrice: "5", deadline: "hour" })).json();
    assert.equal(mainnet.kind, "unavailable");
    assert.equal(mainnet.requiresTestnetConfirmation, true);
    assert.match(mainnet.work.deliverable, /without web research/i);
    assert.equal(calls.mock.callCount(), 0);

    for (const task of [question, "Write a two-sentence welcome for our meetup.", "Summarize this: Meet at our booth on Saturday."]) {
      const preview = await (await quoteRequest({task})).json();
      assert.equal(preview.kind, "matched");
      assert.equal(preview.capabilityId, "rhizo-chat");
      assert.equal(preview.quote, undefined);
      assert.match(preview.inputSharing, /after payment/i);
    }
    process.env.TASKROUTE_RHIZO_TESTNET = "false";
    const closed = await (await quoteRequest({task: "Draft a note for our meetup."})).json();
    assert.equal(closed.kind, "unavailable");
    assert.match(closed.message, /disabled/);
    assert.equal(calls.mock.callCount(), 3);
  } finally {
    if (previous === undefined) delete process.env.TASKROUTE_RHIZO_TESTNET;
    else process.env.TASKROUTE_RHIZO_TESTNET = previous;
  }
});

test("a text explanation keeps its subject separate from the selected Hedera network", () => {
  const prompt = "Explain the difference between testnet and mainnet.";
  assert.equal(explanationPrompt(prompt), prompt);
  assert.equal(requestNetworkHint(prompt), undefined);
  assert.equal(requestNetworkHint("On Hedera Mainnet, " + prompt), "hedera:mainnet");
  assert.equal(requestNetworkHint("Explain the difference between testnet and mainnet on Hedera Mainnet?"), "hedera:mainnet");
  assert.equal(mayNeedOrderBudget(prompt), true);
  assert.equal(explanationPrompt("Explain the current Bitcoin price"), null);
  assert.equal(explanationPrompt("Explain what is in the attached file"), null);
  assert.equal(explanationPrompt("Explain market makers and find recent examples"), null);
  assert.equal(explanationPrompt("What x402 services are available on Mainnet?"), null);
  assert.equal(requestKind("What x402 services are available on Mainnet?"), "catalog");
  assert.equal(requestKind("What is Hedera's network fee conversion on Mainnet?"), "exchange-rate");
});
