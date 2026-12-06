import assert from "node:assert/strict";
import { test } from "node:test";
import { planComposedWork } from "../server/composed-work";
import { findOutcomeSuppliers, findSubcontractLeads } from "../server/outcome-discovery";

test("matches two separate outcomes in either order without a fixed workflow prompt", () => {
  for (const [task, expected] of [
    ["Find open crypto contests and bounties; write a short welcome note", ["scoutbook", "rhizo"]],
    ["Write a short welcome note and list active web3 opportunities", ["rhizo", "scoutbook"]],
    ["Get the BTC/USD price and find open crypto contests and bounties", ["oracle7", "scoutbook"]],
  ] as const) {
    const plan = planComposedWork(task);
    assert.equal(plan?.kind, "ready");
    if (plan?.kind !== "ready") throw Error(task);
    assert.deepEqual(plan.steps.map(step => step.provider), expected);
    assert.ok(plan.steps.every(step => step.inputSource === undefined));
    assert.equal(plan.requiresRhizo, (expected as readonly string[]).includes("rhizo"));
  }

  assert.equal(planComposedWork("Find open crypto contests and bounties; create a product video")?.kind, "unavailable");
  assert.equal(planComposedWork("Find open crypto contests and bounties; translate the shortlist into French")?.kind, "unavailable");
});

test("looks up distinct supplier leads for unmatched parts of the original request", async () => {
  const terms: (readonly string[])[] = [];
  const result = await findOutcomeSuppliers("Compress a PDF and convert a spreadsheet", "hedera:testnet", async (network, aliases) => {
    assert.equal(network, "hedera:testnet");
    terms.push(aliases);
    return { available: true, partial: false, listings: [] };
  });
  assert.deepEqual(terms, [["compress pdf"], ["convert spreadsheet"]]);
  assert.deepEqual(result?.steps.map(step => step.query), ["Requested step 1", "Requested step 2"]);
  assert.ok(result?.steps.every(step => step.offers === 0));
});

test("targets discovery to the blocked subcontract without including buyer input", async () => {
  const plan = planComposedWork("Find open crypto contests and bounties and write a short welcome note");
  assert.equal(plan?.kind, "ready");
  if (plan?.kind !== "ready") throw Error("Expected a combined plan");
  const result = await findSubcontractLeads(plan.steps, [2], "hedera:testnet", async (network, terms) => {
    assert.equal(network, "hedera:testnet");
    assert.deepEqual(terms, ["chat completion", "text generation", "llm inference"]);
    return { available: true, partial: false, listings: [] };
  });
  assert.equal(result.state, "available");
  assert.deepEqual(result.steps, [{ query: "Step 2", offers: 0, listings: [] }]);
});
