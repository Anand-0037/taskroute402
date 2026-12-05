import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { readQuoteMetadata } from "./upstream-quote";
import { vouchMirrorTimeoutMs } from "./worker-timing";
import { decodeX402Header, marketResult, mirrorTransferAmount, snapshotTimestamp, supplierNetwork, supplierTransactionKey, type SupplierQuote } from "./worker-supplier";

export const vouchAsset = "0.0.429274";
export const vouchRecipient = "0.0.11726403";
const feePayer = "0.0.7162784";
const resource = "https://usevouch.fly.dev/v1/price";
const endpoint = resource + "?pair=BTC-USD";
const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const maximumAtomic = 4_000n;

async function mirrorJson(path: string) {
  const response = await fetch(mirror + path, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(vouchMirrorTimeoutMs) });
  if (!response.ok) throw Error("Hedera testnet Mirror Node unavailable");
  return response.json();
}

export async function vouchBalance(seller: string) {
  if (!/^0\.0\.[1-9]\d*$/.test(seller)) throw Error("Invalid Vouch payer");
  const data = await mirrorJson("/accounts/" + seller + "/tokens?token.id=" + vouchAsset);
  const row = Array.isArray(data?.tokens) ? data.tokens.find((item: { token_id?: string }) => item.token_id === vouchAsset) : undefined;
  const amount = mirrorTransferAmount(row?.balance);
  return amount !== null && amount > 0n ? amount : 0n;
}

export async function getVouchQuote(maximum = maximumAtomic): Promise<SupplierQuote> {
  const response = await readQuoteMetadata(endpoint);
  const header = response.headers.get("payment-required");
  await response.body?.cancel();
  if (response.status !== 402 || !header) throw Error("Vouch did not return a payment quote");
  const quote = decodeX402Header(header) as Partial<PaymentRequired> | null;
  if (quote?.x402Version !== 2 || !Array.isArray(quote.accepts) ||
    quote.resource?.url !== resource || quote.resource.mimeType !== "application/json") {
    throw Error("Unexpected Vouch resource");
  }
  const requirement = quote.accepts.find((row: PaymentRequirements) => row?.network === supplierNetwork &&
    row.scheme === "exact" && row.asset === vouchAsset && row.payTo === vouchRecipient &&
    row.extra?.feePayer === feePayer && (row.extra.assetTransferMethod ?? "cryptoTransfer") === "cryptoTransfer" &&
    typeof row.amount === "string" && /^[1-9]\d{0,5}$/.test(row.amount) &&
    BigInt(row.amount) <= maximum && BigInt(row.amount) <= maximumAtomic &&
    Number.isSafeInteger(row.maxTimeoutSeconds) && row.maxTimeoutSeconds >= 30 && row.maxTimeoutSeconds <= 300);
  if (!requirement) throw Error("Vouch quote exceeded the approved test USDC terms");
  const { current_rate: rate } = await mirrorJson("/network/exchangerate");
  if (!Number.isSafeInteger(rate?.hbar_equivalent) || rate.hbar_equivalent <= 0 ||
    !Number.isSafeInteger(rate.cent_equivalent) || rate.cent_equivalent <= 0 ||
    !Number.isSafeInteger(rate.expiration_time) || rate.expiration_time * 1000 <= Date.now()) {
    throw Error("No current testnet accounting conversion rate");
  }
  // One USDC atomic unit is 1/10,000 of a cent. Use the nominal testnet rate with a 10% buffer.
  const divisor = BigInt(rate.cent_equivalent) * 10n;
  const buffered = BigInt(requirement.amount) * 10_000n * BigInt(rate.hbar_equivalent) * 11n;
  return {
    pair: "BTC-USD", provider: "vouch", endpoint, costTinybars: ((buffered + divisor - 1n) / divisor).toString(),
    amount: requirement.amount, asset: vouchAsset, network: supplierNetwork, payTo: vouchRecipient,
    deadlineMs: Math.min(Date.now() + requirement.maxTimeoutSeconds * 1000, rate.expiration_time * 1000),
    paymentRequired: { ...quote, x402Version: 2, resource: quote.resource, accepts: [requirement] }, requirement,
  };
}

export function vouchMarketResult(input: unknown, earliestAggregation = 0) {
  const value = input as { pair?: unknown; status?: unknown; price?: unknown; timestamp?: unknown; sources?: unknown } | null;
  const sources = Array.isArray(value?.sources) ? value.sources as { source?: unknown; outlier?: unknown }[] : [];
  const names = [...new Set(sources.filter(item => item?.outlier === false && typeof item.source === "string")
    .map(item => item.source as string))];
  const aggregated = snapshotTimestamp(value?.timestamp);
  if (value?.status !== "AGREED" || names.length < 2 || !aggregated ||
    Date.parse(aggregated) < earliestAggregation) {
    throw Error("Vouch returned no agreed multi-source BTC snapshot");
  }
  return marketResult("BTC-USD", { pair: value.pair, price: value.price, source: names.join(", ") }, "Vouch") +
    "\nAggregated: " + value.timestamp;
}

export function vouchTransferMatches(payload: unknown, transaction: string, seller: string, amount: string) {
  const rows = (payload as { transactions?: unknown } | null)?.transactions;
  if (!Array.isArray(rows)) return false;
  const primary = rows.filter(row => row && row.scheduled !== true && Number(row.nonce ?? 0) === 0 &&
    typeof row.transaction_id === "string" && supplierTransactionKey(row.transaction_id) === transaction &&
    row.result !== "DUPLICATE_TRANSACTION");
  if (primary.length !== 1) return false;
  const [row] = primary;
  if (row.result !== "SUCCESS" || row.name !== "CRYPTOTRANSFER" || !Array.isArray(row.token_transfers) ||
    row.token_transfers.length !== 2) return false;
  const transfers = new Map(row.token_transfers.filter((entry: { token_id?: string; is_approval?: boolean }) =>
    entry?.token_id === vouchAsset && entry.is_approval !== true).map((entry: { account: string; amount: unknown }) =>
    [entry.account, mirrorTransferAmount(entry.amount)]));
  return transfers.get(seller) === -BigInt(amount) && transfers.get(vouchRecipient) === BigInt(amount);
}
