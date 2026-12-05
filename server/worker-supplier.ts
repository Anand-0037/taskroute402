import { readQuoteMetadata } from "./upstream-quote";
import { marketAssets, marketPairs, paymentNetwork } from "../lib/capabilities";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";

export const supplierAsset = "0.0.0";
export const supplierNetwork = paymentNetwork;
export const supplierPriceCap = "1000000";
export const supplierName = "Oracle7";
const supplierOrigin = "https://oracle7-production.up.railway.app";
export const supplierPayTo = "0.0.11716440";
const approvedFeePayer = "0.0.7162784";

export type MarketPair = (typeof marketPairs)[number];

export function requestedMarketPairs(task: string): MarketPair[] {
  return marketPairs.filter((_, index) => index === 0
    ? /\bhbar\b|\bhedera(?:\s*[/-]\s*usd|\s+(?:market )?price)\b/i.test(task)
    : marketAssets[index].matches.test(task));
}

export function pickMarketPair(task: string): MarketPair | null {
  const explicitUsdPair = /^[a-z]+\s*[/-]\s*usd[.!?]?$/i.test(task.trim());
  if (!explicitUsdPair && !/\b(price|pricing|quote|market|volatility|snapshot)\b/i.test(task)) return null;
  // This route delivers one current, informational USD snapshot with no configurable venue.
  if (/\b(histor(?:y|ical)|yesterday|ago|today's open|open price|closing price|last (?:week|month|year)|from (?!coinbase\b)[\w-]+|kraken|binance|bitstamp|coingecko|coinmarketcap)\b/i.test(task) ||
      /\b(?:19|20)\d{2}\b|\b(?:EUR|GBP|INR|JPY|AUD|CAD|USDT)\b/i.test(task)) return null;
  if (/\b(?:news|headlines?|sentiment|forecasts?|predictions?|videos?|captions?|voiceovers?|slides?|decks?)\b/i.test(task)) return null;
  const matches = requestedMarketPairs(task);
  return matches.length === 1 ? matches[0] : null;
}

export function isMarketPair(pair: string): pair is MarketPair {
  return marketPairs.some((value) => value === pair);
}

export function decodeX402Header(header: string): unknown {
  if (header.length > 32_768) throw new Error("x402 header exceeds the supported size");
  return JSON.parse(header.trimStart().startsWith("{") ? header : Buffer.from(header, "base64").toString("utf8"));
}

export type SupplierQuote = {
  pair: MarketPair;
  provider: "oracle7" | "vouch";
  costTinybars: string;
  endpoint: string;
  amount: string;
  asset: string;
  network: typeof supplierNetwork;
  payTo: string;
  deadlineMs: number;
  paymentRequired: PaymentRequired;
  requirement: PaymentRequirements;
};

export async function getSupplierQuote(pair: string, maximumAmount = supplierPriceCap): Promise<SupplierQuote> {
  if (!isMarketPair(pair)) throw new Error("Unsupported market pair");
  if (!/^\d{1,12}$/.test(maximumAmount) || BigInt(maximumAmount) <= 0n) {
    throw new Error("Invalid supplier spend limit");
  }

  const endpoint = supplierOrigin + "/quote/" + pair;
  const response = await readQuoteMetadata(endpoint);
  const header = response.headers.get("payment-required");
  await response.body?.cancel();
  if (response.status !== 402 || !header) throw new Error("Supplier did not return an x402 quote");

  const challenge = decodeX402Header(header) as Partial<PaymentRequired> | null;
  if (challenge?.x402Version !== 2 || !Array.isArray(challenge.accepts) || challenge.resource?.mimeType !== "application/json") {
    throw new Error("Supplier returned an unsupported x402 challenge");
  }
  if (challenge.resource.url !== supplierOrigin + "/quote/:pair" && challenge.resource.url !== endpoint) {
    throw new Error("Supplier quoted a different resource");
  }

  const requirement = challenge.accepts.find((item) =>
    item?.network === supplierNetwork && item.scheme === "exact" &&
    item.asset === supplierAsset && item.payTo === supplierPayTo &&
    item.extra?.feePayer === approvedFeePayer &&
    (item.extra.assetTransferMethod === undefined || item.extra.assetTransferMethod === "cryptoTransfer") &&
    typeof item.amount === "string" && /^\d{1,12}$/.test(item.amount) &&
    BigInt(item.amount) > 0n && BigInt(item.amount) <= BigInt(maximumAmount) &&
    BigInt(item.amount) <= BigInt(supplierPriceCap) &&
    Number.isSafeInteger(item.maxTimeoutSeconds) && item.maxTimeoutSeconds >= 30 && item.maxTimeoutSeconds <= 120,
  );
  if (!requirement) throw new Error("Supplier quote did not match the approved testnet route or spend limit");

  return {
    pair,
    provider: "oracle7",
    costTinybars: requirement.amount,
    endpoint,
    amount: requirement.amount,
    asset: requirement.asset,
    network: supplierNetwork,
    payTo: requirement.payTo,
    deadlineMs: Date.now() + requirement.maxTimeoutSeconds * 1000,
    paymentRequired: { ...challenge, x402Version: 2, resource: challenge.resource, accepts: [requirement] },
    requirement,
  };
}

export const marketFreshnessWindowMs = 120_000;

export function marketResult(pair: MarketPair, input: unknown, name = supplierName,
  earliestObservation = Date.now() - marketFreshnessWindowMs): string {
  if (typeof input !== "object" || input === null) throw new Error("Supplier returned no market snapshot");
  const data = input as Record<string, unknown>;
  const price = data.price;
  if (data.pair !== pair || typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    throw new Error("Supplier returned an invalid price for the requested pair");
  }

  const lines = [
    pair + " market snapshot",
    "Reported price: " + new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 8 }).format(price),
  ];
  if (typeof data.change1hPct === "number" && Number.isFinite(data.change1hPct)) {
    lines.push("Reported 1-hour change: " + data.change1hPct + "%");
  }
  if (typeof data.volatility1hAnnualised === "number" && Number.isFinite(data.volatility1hAnnualised)) {
    lines.push("Reported annualised volatility: " + data.volatility1hAnnualised);
  }
  const source = typeof data.source === "string" ? data.source.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 120) : "";
  lines.push("Supplier: " + name + (source ? " (" + source + ")" : ""));
  const observedAt = snapshotTimestamp(data.observedAt);
  if (data.observedAt != null && (!observedAt || Date.parse(observedAt) < earliestObservation)) {
    throw Error("Supplier returned an invalid or stale market observation");
  }
  if (observedAt) lines.push("Observed: " + observedAt);
  else lines.push("Source observation time was unavailable.");
  lines.push("Retrieved: " + new Date().toISOString());
  lines.push("Paid on Hedera testnet. Supplier data is informational.");
  return lines.join("\n");
}

export function snapshotTimestamp(value: unknown) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.now() ? value : undefined;
}

export function supplierTransactionKey(transaction: string): string | null {
  const match = /^(0\.0\.\d+)(?:@|-)(\d{9,12})(?:\.|-)(\d{1,9})$/.exec(transaction);
  return match ? match[1] + "-" + match[2] + "-" + match[3].padStart(9, "0") : null;
}
export function mirrorTransferAmount(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d{1,15}$/.test(value)) return BigInt(value);
  return null;
}

export function mirrorAccountNet(transferList: unknown[], account: string): bigint | null {
  let net = 0n;
  for (const transfer of transferList) {
    if (typeof transfer !== "object" || transfer === null) return null;
    const row = transfer as Record<string, unknown>;
    if (row.account !== account) continue;
    const amount = mirrorTransferAmount(row.amount);
    if (amount === null) return null;
    net += amount;
  }
  return net;
}

export function mirrorContainsSupplierTransfer(
  payload: unknown,
  transaction: string,
  payer: string,
  payTo: string,
  amount: string,
): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const rows = (payload as { transactions?: unknown }).transactions;
  if (!Array.isArray(rows)) return false;
  return rows.some((value) => {
    if (typeof value !== "object" || value === null) return false;
    const row = value as Record<string, unknown>;
    if (row.result !== "SUCCESS" || row.name !== "CRYPTOTRANSFER" ||
      row.scheduled === true || Number(row.nonce ?? 0) !== 0 || typeof row.transaction_id !== "string" ||
      supplierTransactionKey(row.transaction_id) !== transaction || !Array.isArray(row.transfers)) {
      return false;
    }
    return mirrorAccountNet(row.transfers, payer) === -BigInt(amount) &&
      mirrorAccountNet(row.transfers, payTo) === BigInt(amount);
  });
}
