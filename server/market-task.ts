import { marketPairs } from "../lib/capabilities";
import { pickMarketPair, requestedMarketPairs, type MarketPair } from "./worker-supplier";

const asset = "(hbar|hedera|btc|bitcoin|eth|ethereum|sol|solana|usdc)";
const marketAsset = asset + "(?:\\s*[/-]\\s*usd| usd)?";
const comparisonRequest = new RegExp(
  "^(?:please )?(?:tell me (?:if|whether)|check (?:if|whether)|is) (?:the )?(?:current |latest )?" +
  marketAsset + "(?: (?:usd )?price)? (?:is )?(above|below|over|under|higher than|lower than) " +
  "(\\$\\s*)?((?:[1-9]\\d{0,2}(?:,\\d{3}){1,3}|\\d{1,12})(?:\\.\\d{1,2})?)\\s*([km])?" +
  "(?: (usd|(?:us )?dollars?))?[.?!]?$", "i",
);
const snapshotQuestion = new RegExp(
  "^(?:(?:please )?how much (?:is|does) (?:one |a |an )?" + marketAsset +
  "(?: worth| cost)?|what(?:'s| is) " + marketAsset + " (?:worth|trading at|going for))" +
  "(?: (?:in|in us) (?:usd|dollars))?(?: right now| now| today)?[.?!]?$", "i",
);
// Match the whole request before offering paid work. An asset mentioned in a
// shopping, trading or automation request is insufficient to authorize a snapshot.
const snapshotNoun = "(?:(?:usd|market|spot) )?(?:price|quote|snapshot)";
const snapshotBody = new RegExp(
  "^(?:" + marketAsset + "(?:'s)? (?:current |latest )?" + snapshotNoun +
  "|" + snapshotNoun + " (?:of |for |on )?(?:one |a |an )?" + marketAsset +
  "|" + asset + "\\s*[/-]\\s*usd)$", "i",
);
const metadataRequest = /\s+(?:and|with) (?:(?:tell me|include|show|return|add) )?(?:the )?(?:source(?: and (?:the )?(?:retrieval time|timestamp|time you retrieved it))?|retrieval time|timestamp)$/i;
const requiredFreshness = /\b(?:freshness|max(?:imum)? age|as of|not older than|no older than|(?:within|last|past) (?:the )?(?:(?:last|past) )?\d+\s*(?:seconds?|minutes?|hours?)|\d+\s*(?:seconds?|minutes?|hours?) old)\b/i;
const simpleMissingAsset = /^(?:(?:what(?:'s| is)|show(?: me)?|give me|get(?: me)?|check) )?(?:the |a )?(?:current |latest |spot )?(?:market |crypto |usd )?(?:price|quote|snapshot)(?: in (?:usd|dollars))?(?: right now| today)?$/i;
const historical = /\b(?:history|historical|yesterday|ago|last (?:week|month|year)|closing price|open price|in (?:19|20)\d{2})\b/i;
const otherCurrency = /\b(?:eur|euros?|gbp|pounds?|inr|rupees?|jpy|yen|aud|cad|usdt)\b|[€£₹¥]/i;

function normalizeMarketRequest(task: string) {
  return task.trim().replace(/[‘’]/g, "'").replace(/\s+/g, " ")
    .replace(/ (?:on|for) hedera testnet(?=[.!?]?$)/i, "");
}

function snapshotAsset(normalized: string) {
  const body = normalized.replace(/[.!?]$/, "").replace(metadataRequest, "")
    .replace(/^(?:please )?(?:(?:can|could|would) you )?(?:(?:i(?:'d like| need| want)(?: to (?:know|check|get|see))? )|(?:give|tell|show|fetch|get) me |(?:check|fetch|get|show|request) |buy (?=[^.!?]*\bsnapshot\b)|what(?:'s| is) )?/i, "")
    .replace(/^(?:a |the )?(?:current |latest |recent |live )?/i, "")
    .replace(/(?: right now| now| today)$/i, "")
    .replace(/ in (?:usd|(?:us )?dollars?)$/i, "");
  const match = snapshotBody.exec(body);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

export type MarketTaskPlan = {
  pair: MarketPair;
  deliverable: string;
  steps: string[];
  thresholdUsd?: string;
  thresholdDirection?: "above" | "below";
};

export function planMarketTask(task: string): MarketTaskPlan | null {
  const normalized = normalizeMarketRequest(task);
  if (requiredFreshness.test(normalized)) return null;
  const comparison = comparisonRequest.exec(normalized);
  const snapshot = snapshotQuestion.exec(normalized);
  const assetName = comparison?.[1] ?? snapshot?.[1] ?? snapshot?.[2] ?? snapshotAsset(normalized);
  const pair = assetName && pickMarketPair(assetName + " price");
  if (!pair) return null;
  const label = pair.replace("-", "/");
  const steps = ["Purchase the " + label + " snapshot", "Check the result matches the requested pair"];
  if (comparison) {
    const thresholdDirection = /^(?:above|over|higher than)$/i.test(comparison[2]) ? "above" : "below";
    const suffix = comparison[5]?.toLowerCase();
    const threshold = Number(comparison[4].replaceAll(",", "")) * (suffix === "m" ? 1_000_000 : suffix === "k" ? 1000 : 1);
    if (threshold <= 0 || threshold >= 1_000_000_000_000 ||
        !(comparison[3] || comparison[6] || /\busd\b/i.test(normalized))) return null;
    const thresholdUsd = threshold.toFixed(2).replace(/\.00$|(?<=\.\d)0$/, "");
    return { pair, deliverable: label + " snapshot and a one-time comparison against " + formatUsd(Number(thresholdUsd)),
      steps: [...steps, "Compare the reported price with " + formatUsd(Number(thresholdUsd))], thresholdDirection, thresholdUsd };
  }
  return { pair, deliverable: label + " snapshot with source and retrieval time", steps };
}

export function marketClarification(task: string): { message: string; alternatives: { label: string; task: string }[] } | null {
  const normalized = normalizeMarketRequest(task).replace(/[.!?]$/, "");
  if (planMarketTask(normalized)) return null;
  const pairs = requestedMarketPairs(normalized);
  let message: string;
  if (simpleMissingAsset.test(normalized)) {
    message = "Which asset do you want a current USD price for?";
  } else {
    const priceRequest = /\b(?:prices?|quotes?|snapshots?|worth|how much)\b|[/-]usd\b/i.test(normalized);
    if (!pairs.length || !priceRequest) return null;
    if (pairs.length > 1) message = "Each snapshot covers one asset. Which price do you want first?";
    else if (historical.test(normalized)) message = "Historical prices are unavailable. Would a current USD snapshot help?";
    else if (otherCurrency.test(normalized)) message = "This service quotes in US dollars. Would a USD snapshot help?";
    else return null;
  }
  return { message, alternatives: (pairs.length ? pairs : marketPairs).map(pair => {
    const label = pair.replace("-", "/");
    return { label, task: "Get a current " + label + " market snapshot" };
  }) };
}

function formatUsd(price: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 8 }).format(price);
}

// The raw value has already passed the supplier adapter's pair and output validation.
export function applyMarketTaskResult(plan: MarketTaskPlan | null, deliveredText: string, rawInput: unknown) {
  if (!plan?.thresholdDirection || !plan.thresholdUsd) return deliveredText;
  const price = (rawInput as { price?: unknown } | null)?.price;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    throw Error("Cannot complete the price comparison without a valid reported price");
  }
  const threshold = Number(plan.thresholdUsd);
  const meetsCondition = plan.thresholdDirection === "above" ? price > threshold : price < threshold;
  const decision = meetsCondition ? "Met" : "Not met";
  return deliveredText + "\nThreshold check: " + decision + " (" + plan.thresholdDirection + " " +
    formatUsd(threshold) + "). This is a one-time check.";
}
