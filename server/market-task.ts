import { pickMarketPair, type MarketPair } from "./worker-supplier";

const comparisonRequest =
  /^(?:please )?(?:tell me (?:if|whether)|check (?:if|whether)|is) (?:the )?(?:current |latest )?(hbar|hedera|btc|bitcoin|eth|ethereum|sol|solana|usdc)(?:(?:\/|-)usd)? (?:usd )?price (?:is )?(above|below) (?:\$\s*)?((?:[1-9]\d{0,2}(?:,\d{3}){1,3}|\d{1,12})(?:\.\d{1,2})?)(?: usd)?[.?!]?$/i;
const sourceConstraint = /\b(?:via \w+|(?:from|using|only|on) (?:the )?coinbase|coinbase (?:only|spot|price|market))\b/i;
const metadataRequest = /\b(?:and|with) (?:(?:tell me|include|show|return|add) )?(?:the )?(?:source(?: and (?:the )?(?:retrieval time|timestamp|time you retrieved it))?|retrieval time|timestamp)[.?!]?$/i;
const extraClause = /\b(?:and|or|also|then)\b|;/i;
const otherWork =
  /\b(?:above|below|higher than|lower than|threshold|alerts?|notifications?|notify|send|email|trades?|trading|buy (?!a (?:current |latest )?snapshot)|sell|place|positions?|invest(?:ment)?|recommend(?:ation)?|convert|compar\w*|calculat\w*|download|export|csv|json|analysis|analy[sz]e)\b/i;

export type MarketTaskPlan = {
  pair: MarketPair;
  deliverable: string;
  steps: string[];
  thresholdUsd?: string;
  thresholdDirection?: "above" | "below";
};

export function planMarketTask(task: string): MarketTaskPlan | null {
  const normalized = task.trim().replace(/\s+/g, " ");
  const comparison = comparisonRequest.exec(normalized);
  const pair = pickMarketPair(comparison ? comparison[1] + " price" : normalized);
  if (!pair) return null;
  const label = pair.replace("-", "/");
  const steps = ["Purchase the " + label + " snapshot", "Check the result matches the requested pair"];
  if (comparison) {
    const thresholdDirection = comparison[2].toLowerCase() === "above" ? "above" : "below";
    const thresholdUsd = comparison[3].replaceAll(",", "");
    if (Number(thresholdUsd) <= 0 || !(/\$|\busd\b/i.test(normalized))) return null;
    return { pair, deliverable: label + " snapshot and a one-time comparison against " + formatUsd(Number(thresholdUsd)),
      steps: [...steps, "Compare the reported price with " + formatUsd(Number(thresholdUsd))], thresholdDirection, thresholdUsd };
  }
  if (otherWork.test(normalized) || sourceConstraint.test(normalized) || extraClause.test(normalized.replace(metadataRequest, "")) || /https?:\/\//i.test(normalized)) return null;
  return { pair, deliverable: label + " snapshot with source and retrieval time", steps };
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