import { conditionalFreshnessMs, conditionalPrimarySource, usdAtomic, type MarketReading } from "../lib/conditional-market";
import { readQuoteMetadata } from "./upstream-quote";

const endpoint = "https://api.kraken.com/0/public/PostTrade?symbol=BTC%2FUSD&count=1";

export function krakenReading(payload: unknown, now = Date.now()): MarketReading {
  const data = payload as { error?: unknown; result?: { trades?: unknown } } | null;
  const trades = data?.result?.trades;
  const row = Array.isArray(trades) && trades.length === 1 ? trades[0] as Record<string, unknown> | null : null;
  const timestamp = row?.trade_ts;
  const price = row?.price;
  const observed = typeof timestamp === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(timestamp)
    ? Date.parse(timestamp) : NaN;
  if (!Array.isArray(data?.error) || data.error.length !== 0 || row?.symbol !== "BTC/USD" ||
      typeof price !== "string" || usdAtomic(price) === null ||
      !Number.isFinite(observed) || observed > now || observed < now - conditionalFreshnessMs) {
    throw Error("Kraken did not return a valid recent BTC/USD trade.");
  }
  return { priceUsd: price, observedAt: new Date(observed).toISOString(),
    retrievedAt: new Date(now).toISOString(), source: conditionalPrimarySource };
}

export async function readKrakenTrade() {
  const response = await readQuoteMetadata(endpoint);
  if (!response.ok) throw Error("Kraken could not provide the required BTC/USD trade.");
  return krakenReading(await response.json());
}

export async function krakenAvailable() {
  return readKrakenTrade().then(() => true, () => false);
}
