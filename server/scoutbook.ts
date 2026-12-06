import { readQualifiedChallenge } from "./execution/qualified-route";
import { readQuoteMetadata } from "./upstream-quote";
import { mirrorContainsSupplierTransfer, supplierAsset, supplierNetwork, supplierTransactionKey } from "./worker-supplier";

export const scoutbookProvider = "scoutbook";
export const scoutbookPayTo = "0.0.11747187";
export const scoutbookFeePayer = "0.0.7162784";
export const scoutbookEndpoint = "https://scoutbook-agent.fly.dev/testnet/api/feed";
export const scoutbookSpendCap = 5_000_000n;
const timeoutSeconds = 300;
const feedMaxAgeMs = 2 * 60 * 60_000;
const feedClockSkewMs = 2 * 60_000;
const maxFeedItems = 100;
const maxShortlistItems = 5;
const dollar = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export async function getScoutbookQuote(cap = scoutbookSpendCap.toString()) {
  if (!/^[1-9]\d{0,11}$/.test(cap)) throw Error("Invalid Scoutbook spend limit.");
  const quotedAfter = Date.now();
  const reply = await readQuoteMetadata(scoutbookEndpoint);
  const header = reply.headers.get("payment-required");
  await reply.body?.cancel();
  if (reply.status !== 402 || !header) throw Error("Scoutbook did not return an unsigned x402 challenge.");
  const amountCap = BigInt(cap);
  const { paymentRequired, requirement } = readQualifiedChallenge(header, {
    endpoint: scoutbookEndpoint, network: supplierNetwork, asset: supplierAsset, payTo: scoutbookPayTo, feePayer: scoutbookFeePayer,
    maxAmount: amountCap < scoutbookSpendCap ? amountCap : scoutbookSpendCap, minTimeoutSeconds: timeoutSeconds,
    maxTimeoutSeconds: timeoutSeconds,
  });
  return {
    provider: scoutbookProvider, endpoint: scoutbookEndpoint, network: supplierNetwork, asset: supplierAsset,
    amount: requirement.amount, costTinybars: requirement.amount, payTo: scoutbookPayTo, feePayer: scoutbookFeePayer,
    deadlineMs: quotedAfter + requirement.maxTimeoutSeconds * 1_000, paymentRequired, requirement,
  } as const;
}

export function scoutbookTransferMatches(payload: unknown, transaction: string, seller: string, amount: string) {
  if (!transaction.startsWith(scoutbookFeePayer + "-") || !/^[1-9]\d{0,7}$/.test(amount) || BigInt(amount) > scoutbookSpendCap) return false;
  const listed = asRecord(payload)?.transactions;
  if (!Array.isArray(listed)) return false;
  const primary = listed.map(asRecord).filter(row => row && typeof row.transaction_id === "string" &&
    row.result !== "DUPLICATE_TRANSACTION" && row.scheduled !== true && Number(row.nonce ?? 0) === 0 &&
    supplierTransactionKey(row.transaction_id) === transaction);
  if (primary.length !== 1) return false;
  const [record] = primary;
  if (!record || (record.token_transfers != null && (!Array.isArray(record.token_transfers) || record.token_transfers.length)) ||
      (record.nft_transfers != null && (!Array.isArray(record.nft_transfers) || record.nft_transfers.length))) return false;
  return mirrorContainsSupplierTransfer({ transactions: primary }, transaction, seller, scoutbookPayTo, amount);
}

function asRecord(input: unknown): Record<string, unknown> | null {
  return input !== null && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown> : null;
}

function publisherLink(source: unknown, input: unknown) {
  if (typeof input !== "string" || input.length > 500 || /\s/.test(input)) return null;
  const url = URL.parse(input);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const { hostname, pathname } = url;
  const valid = (source === "superteam" && hostname === "earn.superteam.fun" && /^\/listing\/[a-z0-9-]+\/?$/i.test(pathname)) ||
    (source === "devpost" && /^[a-z0-9-]+\.devpost\.com$/i.test(hostname) && pathname === "/") ||
    (source === "github" && hostname === "github.com" && /^\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*\/?$/.test(pathname));
  if (!valid) return null;
  return url.origin + pathname.replace(/\/$/, "");
}

export function scoutbookResult(value: unknown, nowMs = Date.now()) {
  const feed = asRecord(value);
  const at = feed?.at;
  const timestamp = typeof at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(at)
    ? Date.parse(at) : NaN;
  if (!feed || !Number.isFinite(nowMs) || !Number.isFinite(timestamp) || timestamp < nowMs - feedMaxAgeMs ||
      timestamp > nowMs + feedClockSkewMs || !Array.isArray(feed.items) || feed.count !== feed.items.length ||
      feed.items.length > maxFeedItems || !Array.isArray(feed.errors) ||
      feed.errors.length > 10 || !feed.errors.every(error => typeof error === "string" && error.length <= 500)) {
    throw Error("Scoutbook did not return a fresh, valid feed envelope.");
  }

  const today = new Date(nowMs).toISOString().slice(0, 10);
  const seen = new Set<string>();
  const shortlist: string[] = [];
  for (const value of feed.items) {
    const item = asRecord(value);
    const url = publisherLink(item?.source, item?.url);
    const title = typeof item?.title === "string" ? item.title.trim() : "";
    const deadline = item?.deadline;
    if (!url || seen.has(url) || !title || title.length > 200 || /[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(title) ||
        typeof deadline !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(deadline) || deadline <= today) continue;
    const date = Date.parse(deadline);
    if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== deadline) continue;
    seen.add(url);
    const prize = item?.prizeUsd;
    const score = item?.score;
    const details = ["Listed deadline: " + deadline];
    if (typeof prize === "number" && Number.isFinite(prize) && prize > 0 && prize <= 1_000_000_000) {
      details.push("Listed prize: " + dollar.format(prize));
    }
    if (typeof score === "number" && Number.isInteger(score) && score >= 0 && score <= 100) {
      details.push("Scoutbook score: " + score + "/100");
    }
    shortlist.push((shortlist.length + 1) + ". " + title + "\n" + details.join(" · ") + "\nSource: " + url);
    if (shortlist.length === maxShortlistItems) break;
  }
  if (!shortlist.length) throw Error("Scoutbook did not return a supported opportunity with a future deadline.");
  return [
    "Open crypto contests and bounties",
    "Scoutbook feed as of " + new Date(timestamp).toISOString() + ". Dates are provided by the listing source. Check the original listing for eligibility and closing time.",
    ...(feed.errors.length ? ["Scoutbook reported incomplete source coverage."] : []),
    ...shortlist,
  ].join("\n\n");
}
