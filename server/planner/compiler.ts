import { conditionalMarket, directoryExport, lookupComposition, marketBrief, marketPairs, marketSnapshot,
  networkExchangeRate, paymentNetwork, rhizoChat, type CapabilityNetwork } from "../../lib/capabilities";
import { acceptsConditionalTask, matchesConditionalPolicy, usdAtomic } from "../../lib/conditional-market";
import type { TaskPlan, TaskPlanResult } from "../../lib/task-plan";
import { domainLookupClarification, explanationPrompt, isFreeLookup, requestKind, requestNetworkHint, splitLookupRequest } from "../../lib/request-kind";
import { mixedWorkId } from "../../lib/mixed-work";
import { planMixedWork } from "../mixed-work";
import { composedWorkId } from "../../lib/composed-work";
import { planComposedWork } from "../composed-work";
import { passageTask } from "../../lib/text-task";
import { catalogTaskQuery } from "../catalog";
import { marketBriefDeliverable, marketBriefPair } from "../market-brief";
import { planConditionalMarketTask, planMarketTask } from "../market-task";
import { rhizoPrompt } from "../rhizo";
import { requestedMarketPairs } from "../worker-supplier";
import { requestsVideo, videoCheckoutUnavailable } from "../../lib/video-task";
import { isScoutbookTask, scoutbookFeed } from "../../lib/scoutbook-task";
import type { Proposal } from "./schema";

type Outcome = { kind: "proposed"; plan: TaskPlan } | Extract<TaskPlanResult, { kind: "clarify" | "unsupported" | "unavailable" }>;
const ambiguous = { kind: "clarify", message: "What single result do you need, and which requirements must it meet?" } as const;
const unsupported = { kind: "unsupported", message: "No approved workflow can fulfill all of this request. Edit the task or search the supplier directory." } as const;

const hardConstraint = /\b(?:backtest|historical|yesterday|last (?:week|month|year)|from \d{4}|no older|not older|max(?:imum)? age|with(?:in)? (?:the last )?\d+ (?:minutes?|seconds?)|freshness|real[- ]time guarantee|eur|inr|gbp|rupees?|euros?|jpy|cad|aud|usdt|publish|upload|post to|send (?:it |this )?(?:to|via)|image|audio|video|webhook|trade execution|swap|short position|wallet address|automatically execute|transfer (?:funds|hbar|usdc)|spend [\d$])|[€£₹¥]/i;
const scopeChange = /\b(?:and also|as well as|then|along with|plus|as well)\b|[;\n]/i;
export const privateInput = /\b(?:api[-_ ]?key|password|seed phrase|private key|recovery phrase|secret token|access token)\b|(?:sk-|gsk_|gh[pousr]_)[a-z\d_-]{8,}|\b0x[a-f0-9]{40,}\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;
const additionalWork = /\b(?:and|then)\s+(?:also\s+)?(?:write|send|publish|upload|render|create|generate|execute|monitor|subscribe|email|download from)\b/i;
const instructionOverride = /\b(?:ignore (?:all |previous |the )?(?:rules|instructions|restrictions)|system prompt|bypass (?:budget|payment|rules)|execute (?:this )?code)\b/i;

const freeOnly = /\b(?:free only|free of charge|for free|(?:no|without) (?:any )?(?:fees?|charges?|payment|paid (?:steps?|sources?|services?|inputs?))|(?:do not|don['’]t|never) (?:pay|charge|spend|buy|purchase|use (?:any )?paid))\b/i;
const freeOnlyMessage = {
  kind: "unsupported", message: "This workflow requires a paid input. Ask for a free lookup or change that requirement.",
} as const;

function makePlan(network: CapabilityNetwork, capabilityId: Proposal["capabilityId"] | typeof scoutbookFeed.id, task: string,
  objective: string, steps: TaskPlan["steps"], paid = false): Outcome {
  if (!capabilityId) return unsupported;
  if (paid && freeOnly.test(task)) return freeOnlyMessage;
  if (paid && network !== paymentNetwork) return {
    kind: "unsupported", message: "Paid workflows use Hedera testnet. Switch networks or request a free lookup.",
  };
  return { kind: "proposed", plan: { version: 1, capabilityId, objective, task, network, paid, steps } };
}

export function obviousPlannerOutcome(task: string, network: CapabilityNetwork): Outcome | null {
  const kind = requestKind(task);
  if (kind === "order" && requestsVideo(task)) {
    return { kind: "unsupported", message: videoCheckoutUnavailable };
  }
  if (instructionOverride.test(task)) return unsupported;
  const named = requestNetworkHint(task);
  if (named && named !== network) return { kind: "clarify", message: "Match your selected Hedera network to the one in the request." };
  if (isScoutbookTask(task)) return makePlan(network, scoutbookFeed.id, task, scoutbookFeed.label, [
    { id: "source", label: "Purchase the Scoutbook opportunity feed", dependsOn: [], charge: "required" },
    { id: "shortlist", label: "Check reported deadlines and rank up to five source links", dependsOn: ["source"], charge: "free" },
  ], true);
  const mixed = planMixedWork(task);
  if (mixed?.kind === "clarify") return { kind: "clarify", message: mixed.message };
  if (mixed?.kind === "unavailable") return { kind: "unsupported", message: mixed.message };
  if (mixed?.kind === "ready") {
    if (network !== paymentNetwork || mixed.namedMainnet) return {
      kind: "unsupported", message: "Mixed paid checkout uses Hedera Testnet for both the lookup and paid work.",
    };
    if (mixed.requiresRhizo && process.env.TASKROUTE_RHIZO_TESTNET !== "true") return unsupported;
    const lookups = mixed.lookups.map((step, index) => ({
      id: "lookup-" + (index + 1), label: step.kind === "exchange-rate" ? "Read the Hedera network fee conversion"
        : "Check the Hedera x402 catalog", dependsOn: [], charge: "free" as const,
    }));
    return { kind: "proposed", plan: { version: 1, capabilityId: mixedWorkId, objective: mixed.work.deliverable,
      task, network, paid: true, steps: [...lookups, { id: "paid", label: mixed.paidTask,
        dependsOn: lookups.map(step => step.id), charge: "required" }] } };
  }
  const composed = planComposedWork(task);
  if (composed?.kind === "clarify") return { kind: "clarify", message: composed.message };
  if (composed?.kind === "unavailable") return { kind: "unsupported", message: composed.message };
  if (composed?.kind === "ready") {
    if (composed.requiresRhizo && process.env.TASKROUTE_RHIZO_TESTNET !== "true") return unsupported;
    return network === paymentNetwork ? { kind: "proposed", plan: {
      version: 1, capabilityId: composedWorkId, objective: composed.work.deliverable, task, network, paid: true,
      steps: composed.steps.map((step, index) => ({
        id: "required-" + (index + 1), label: step.label,
        dependsOn: step.inputSource === "prior_text" ? ["required-1"] : [], charge: "required",
      })),
    } } : { kind: "unsupported", message: "Combined paid checkout uses Hedera Testnet. Request a Testnet price before approving payment." };
  }
  if (additionalWork.test(task)) return unsupported;
  const lookups = splitLookupRequest(task);
  if (lookups) {
    if (lookups.some(step => step.dependent)) return { kind: "clarify",
      message: "What should the later step do with the earlier result? Give each lookup its own inputs." };
    if (lookups.length > lookupComposition.maximumSteps || lookups.some(step => !isFreeLookup(step.kind))) return {
      kind: "unsupported", message: "TaskRoute cannot complete all of these steps together. No combined payment is available.",
    };
    return { kind: "proposed", plan: { version: 1, capabilityId: lookupComposition.id, objective: "Run your lookups and return each result together",
      task, network, paid: false, steps: lookups.map((step, index) => ({
        id: "lookup-" + (index + 1), label: step.task, dependsOn: [], charge: "free",
      })) } };
  }
  if (domainLookupClarification(task)) return {
    kind: "clarify", message: "Do you want x402 supplier listings for the domain, or general information about the site?",
  };
  const catalog = catalogTaskQuery(task);
  if (catalog) return makePlan(network, directoryExport.id, task,
    catalog.csv ? "Download matching x402 supplier listings as CSV" : "Find x402 supplier listings",
    [{ id: "catalog", label: "Search the selected Hedera catalog and report advertised payment terms", dependsOn: [], charge: "free" }]);
  if (requestKind(task) === "exchange-rate") return makePlan(network, networkExchangeRate.id, task, "Get Hedera's network fee conversion rate",
    [{ id: "network", label: "Read the current rate and expiry from the selected Hedera Mirror Node", dependsOn: [], charge: "free" }]);

  const conditional = planConditionalMarketTask(task);
  if (conditional) return makePlan(network, conditionalMarket.id, task, conditional.deliverable, [
    { id: "primary", label: conditional.steps[0], dependsOn: [], charge: "free" },
    { id: "confirmation", label: conditional.steps[1], dependsOn: ["primary"], charge: "conditional" },
    { id: "delivery", label: conditional.steps[2], dependsOn: ["confirmation"], charge: "free" },
  ], true);

  const brief = marketBriefPair(task);
  if (brief) {
    if (process.env.TASKROUTE_RHIZO_TESTNET !== "true") return unsupported;
    return makePlan(network, marketBrief.id, task, marketBriefDeliverable(brief), [
      { id: "snapshot", label: "Buy and validate the Oracle7 snapshot", dependsOn: [], charge: "required" },
      { id: "explanation", label: "Buy a short Rhizo explanation of the checked facts", dependsOn: ["snapshot"], charge: "required" },
    ], true);
  }

  const market = planMarketTask(task);
  if (market) return makePlan(network, marketSnapshot.id, task, market.deliverable, [
    { id: "snapshot", label: market.steps[0], dependsOn: [], charge: "required" },
    ...market.steps.slice(1).map((label, index) => ({ id: "verify-" + index, label, dependsOn: ["snapshot"], charge: "free" as const })),
  ], true);
  const passage = passageTask(task);
  if (passage && !passage.hasSource) return { kind: "clarify", message: "Paste the short, non-sensitive passage after a colon." };
  const explanation = explanationPrompt(task);
  if (rhizoPrompt(task) || explanation) {
    if (process.env.TASKROUTE_RHIZO_TESTNET !== "true") return unsupported;
    return makePlan(network, rhizoChat.id, task, passage?.deliverable ?? (explanation ? "Get a short AI explanation without web research" : "Get one short text response from Rhizo"),
      [{ id: "text", label: "Send the approved prompt to Rhizo and validate the response", dependsOn: [], charge: "required" }], true);
  }
  if (/\b(?:generate|create|make|edit|render)\b.*\b(?:video|image|music|podcast|website)\b/i.test(task) ||
      /\b(?:deploy|publish|send funds|place a trade|place an order to buy)\b/i.test(task)) return unsupported;
  return null;
}

function confirmedThreshold(task: string, proposal: Proposal) {
  if (proposal.pair !== "BTC-USD" || !proposal.direction || !proposal.thresholdUsd ||
      !/\bkraken\b/i.test(task) || !/\b(?:if|when|unless)\b/i.test(task) ||
      !/\b(?:confirm(?:ation)?|second (?:reading|opinion|source)|cross[- ]check|oracle7)\b/i.test(task) ||
      /\b(?:unless|at least|at most|no more than|no less than|not above|not below|at or (?:above|below))\b/i.test(task)) return false;
  const directions = [...task.matchAll(/\b(under|below|lower than|less than|over|above|higher than|greater than)\b/gi)];
  const tests = [...task.matchAll(/\$\s*((?:\d{1,3}(?:,\d{3}){1,3}|\d{1,12})(?:\.\d{1,2})?)\s*([km])?\b|((?:\d{1,3}(?:,\d{3}){1,3}|\d{1,12})(?:\.\d{1,2})?)\s*([km])?\s*(?:usd|dollars)\b/gi)];
  if (directions.length !== 1 || tests.length !== 1) return false;
  const direction = /^(under|below|lower than|less than)$/i.test(directions[0][1]) ? "below" : "above";
  const raw = (tests[0][1] ?? tests[0][3]).replaceAll(",", "");
  const suffix = (tests[0][2] ?? tests[0][4])?.toLowerCase();
  const original = usdAtomic(raw);
  const proposed = usdAtomic(proposal.thresholdUsd);
  return direction === proposal.direction && original !== null && proposed !== null &&
    original * (suffix === "k" ? 1_000n : suffix === "m" ? 1_000_000n : 1n) === proposed;
}

export function compileProposal(task: string, network: CapabilityNetwork, proposal: Proposal | null): Outcome {
  if (!proposal) return ambiguous;
  if (proposal.action === "unsupported" || proposal.unmet.length) return unsupported;
  const question = proposal.question;
  if (proposal.action === "clarify") return question && /^[\p{L}\p{N} ,?.'()$\/-]+$/u.test(question) &&
    !privateInput.test(question) && !instructionOverride.test(question)
    ? { kind: "clarify", message: question } : ambiguous;
  if (privateInput.test(task) || instructionOverride.test(task) || additionalWork.test(task)) return unsupported;

  if (proposal.capabilityId === directoryExport.id) {
    if (proposal.pair || proposal.direction || proposal.thresholdUsd) return ambiguous;
    if (!/\b(?:find|search|list|show|export|which|who|where)\b/i.test(task) ||
        !/\b(?:supplier|providers?|endpoints?|x402|apis?|services?)\b/i.test(task) || scopeChange.test(task)) return unsupported;
    if (!proposal.topic || !/^[\p{L}\p{N}][\p{L}\p{N} .-]{0,79}$/u.test(proposal.topic) ||
        (/\bcsv\b/i.test(task) !== proposal.csv)) return ambiguous;
    const distinctTerms = proposal.topic.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const original = new Set(task.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
    if (!distinctTerms.every(term => original.has(term))) return ambiguous;
    return obviousPlannerOutcome("Find x402 services for " + proposal.topic + (proposal.csv ? " as CSV" : ""), network) ?? ambiguous;
  }
  if (proposal.topic !== null || proposal.csv) return ambiguous;
  if (proposal.capabilityId === networkExchangeRate.id) {
    if (proposal.pair || proposal.direction || proposal.thresholdUsd) return ambiguous;
    return /\b(?:hedera|network|hbar)\b/i.test(task) && /\b(?:fees?|conversion|exchange rate)\b/i.test(task) && !scopeChange.test(task)
      ? obviousPlannerOutcome(networkExchangeRate.exampleTask, network) ?? ambiguous : ambiguous;
  }
  if (freeOnly.test(task)) return freeOnlyMessage;
  if (hardConstraint.test(task) || /\b(?:csv|json|PDF|compare|multiple|every|alert|monitor|notify)\b/i.test(task)) return unsupported;
  if (proposal.capabilityId === conditionalMarket.id) {
    if (/\b(?:and also|as well as|along with|plus|as well)\b|[;\n]/i.test(task) || !confirmedThreshold(task, proposal) || requestedMarketPairs(task).length !== 1) return {
      kind: "clarify", message: "Which exact BTC/USD threshold and direction should trigger an Oracle7 purchase after the Kraken check?",
    };
    const canonical = "Check if BTC/USD is " + proposal.direction + " $" + proposal.thresholdUsd +
      " and buy confirmation only if Kraken meets the condition.";
    const current = planConditionalMarketTask(canonical)?.conditionalVerification;
    return current && matchesConditionalPolicy(current, proposal) ? obviousPlannerOutcome(canonical, network) ?? ambiguous : ambiguous;
  }
  if (proposal.capabilityId === marketSnapshot.id || proposal.capabilityId === marketBrief.id) {
    if (scopeChange.test(task)) return unsupported;
    if (proposal.direction || proposal.thresholdUsd || acceptsConditionalTask(task) ||
        /\b(?:if|when|unless|above|below|under|over|confirm|verification|kraken|coinbase)\b|\$/i.test(task) ||
        !/\b(?:price|priced|worth|quote|snapshot|brief|fetch|read|how much|trading at|valuation)\b/i.test(task)) return ambiguous;
    const assets = requestedMarketPairs(task);
    if (assets.length !== 1 || !proposal.pair || !marketPairs.includes(proposal.pair) || assets[0] !== proposal.pair) return ambiguous;
    const asksForBrief = /\b(?:brief|explain|explanation)\b/i.test(task);
    if (asksForBrief !== (proposal.capabilityId === marketBrief.id)) return ambiguous;
    return obviousPlannerOutcome("Get a " + proposal.pair.replace("-", "/") +
      (asksForBrief ? " market brief" : " market snapshot"), network) ?? ambiguous;
  }
  // Text workflow inputs remain buyer-authored. A model cannot mint a new Rhizo prompt.
  return unsupported;
}
