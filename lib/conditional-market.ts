export const conditionalMarketId = "conditional-market-verification";
export const conditionalFreshnessMs = 120_000;
export const conditionalObservationSeparationMs = 30_000;
export const conditionalPrimarySource = "Kraken BTC/USD spot trade";
export const conditionalMarketExample = "Check if BTC/USD is below $50,000 and buy confirmation only if Kraken meets the condition.";

export type ConditionalPolicy = { direction: "above" | "below"; thresholdUsd: string };
export type MarketReading = { priceUsd: string; observedAt: string | null; retrievedAt: string; source: string };
export type ConditionalDecision = { branch: "skip" | "purchase"; primary: MarketReading };
export type ConditionalReceipt = ConditionalDecision & {
  policy: ConditionalPolicy;
  confirmation?: MarketReading;
  outcome?: "no-trigger" | "both-reported-trigger" | "hold-for-review";
  spendStatus: "skipped" | "purchased" | "pending" | "under-review" | "not-purchased";
  maximumSupplierTinybars: string;
  actualSupplierTinybars: string | null;
  unusedSupplierTinybars: string | null;
  sellerFeesTinybars: string | null;
  contributionBeforeOperatingCostsTinybars: string | null;
};

export function usdAtomic(value: string) {
  if (typeof value !== "string" || !/^\d{1,12}(?:\.\d{1,8})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const amount = BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
  return amount > 0n ? amount : null;
}

export function meetsThreshold(priceUsd: string, policy: ConditionalPolicy) {
  const price = usdAtomic(priceUsd);
  const threshold = usdAtomic(policy.thresholdUsd);
  if (price === null || threshold === null) throw Error("Invalid USD threshold or reported price.");
  return policy.direction === "above" ? price > threshold : price < threshold;
}

export function acceptsConditionalTask(task: string) {
  return /\b(?:confirm(?:ation)?|oracle7)\b.*\bonly (?:if|when) kraken\b/i.test(task);
}

function oracleReportsCoinbase(source: string) {
  return /^(?:Oracle7 \()?Coinbase(?:\b|$)/i.test(source) && !/kraken/i.test(source);
}

type Evaluation =
  | { outcome: "no-trigger" }
  | { outcome: "both-reported-trigger" }
  | { outcome: "hold-for-review"; reason: "threshold" | "source" | "observation-time" };

function readingTime(value: unknown) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) ? Date.parse(value) : NaN;
}

function recentObservation(observed: number, retrieved: number) {
  return observed <= retrieved && observed >= retrieved - conditionalFreshnessMs;
}

// All callers use the recorded fetch time, so review and agreement never change as the receipt ages.
export function evaluateConditionalDelivery(policy: ConditionalPolicy, decision: ConditionalDecision,
  confirmation?: MarketReading | null): Evaluation | null {
  if (!policy || (policy.direction !== "above" && policy.direction !== "below") ||
      usdAtomic(policy.thresholdUsd) === null || !decision?.primary ||
      decision.primary.source !== conditionalPrimarySource || usdAtomic(decision.primary.priceUsd) === null) return null;
  const primaryTime = readingTime(decision.primary.observedAt);
  const primaryRetrieved = readingTime(decision.primary.retrievedAt);
  if (!recentObservation(primaryTime, primaryRetrieved)) return null;
  if (!meetsThreshold(decision.primary.priceUsd, policy)) {
    return decision.branch === "skip" && !confirmation ? { outcome: "no-trigger" } : null;
  }
  if (decision.branch !== "purchase" || !confirmation || usdAtomic(confirmation.priceUsd) === null ||
      typeof confirmation.source !== "string" || !confirmation.source.startsWith("Oracle7 (")) return null;
  const confirmationRetrieved = readingTime(confirmation.retrievedAt);
  if (!(confirmationRetrieved >= primaryRetrieved)) return null;
  if (!meetsThreshold(confirmation.priceUsd, policy)) return { outcome: "hold-for-review", reason: "threshold" };
  if (!oracleReportsCoinbase(confirmation.source)) return { outcome: "hold-for-review", reason: "source" };
  const confirmationTime = readingTime(confirmation.observedAt);
  if (!recentObservation(primaryTime, confirmationRetrieved) || !recentObservation(confirmationTime, confirmationRetrieved) ||
      Math.abs(primaryTime - confirmationTime) > conditionalObservationSeparationMs) {
    return { outcome: "hold-for-review", reason: "observation-time" };
  }
  return { outcome: "both-reported-trigger" };
}
