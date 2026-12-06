import assert from "node:assert/strict";
import { test } from "node:test";
import { generalTextInstruction, generalTextPrompt, mayNeedOrderBudget, usesTextSupplier } from "../lib/request-kind";
import { rhizoPrompt } from "../server/rhizo";

test("open-ended text work is subcontracted to the text supplier with a length limit", () => {
  for (const task of ["Plan a 3-day itinerary for Tokyo", "Give me 5 startup ideas for AI agents", "Suggest a name for my coffee shop"]) {
    const prompt = generalTextPrompt(task);
    assert.equal(prompt, generalTextInstruction + task);
    assert.equal(mayNeedOrderBudget(task), true);
    assert.equal(usesTextSupplier(task), true);
    // Existing workers fulfill the stored "Ask Rhizo:" form unchanged.
    assert.equal(rhizoPrompt("Ask Rhizo: " + prompt), prompt);
  }
});

test("specialised, live, sensitive, payment and media requests are not treated as general text", () => {
  for (const task of ["Get a current BTC/USD market snapshot", "Find open crypto contests and bounties", "Find x402 endpoints for LLM inference",
    "Make a short product video with captions", "Send 5 HBAR to 0.0.123", "Generate an image of a cat", "What's the weather today in Delhi",
    "Store my seed phrase safely somewhere", "Write a short welcome note, then translate it into Spanish", "Explain how a Merkle tree works",
    "Audit my Solidity smart contract for reentrancy and return a patch"]) {
    assert.equal(generalTextPrompt(task), null, task);
  }
});
