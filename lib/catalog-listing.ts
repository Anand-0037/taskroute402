import type { scoutbookFeed } from "./scoutbook-task";
import type { CapabilityNetwork, marketPairs } from "./capabilities";

export type CatalogEvidence = "directory" | "operator-manifest" | "live-challenge";
export type SourceReference = { name: string; url: string; evidence: CatalogEvidence };
export type CatalogRequestExample = { method: "GET" } | { method: "POST"; body: string };

export type CatalogOrder = { capability: "market-snapshot"; pair: (typeof marketPairs)[number] } | { capability: "rhizo-chat" | typeof scoutbookFeed.id };

export function catalogResultLinks(network: CapabilityNetwork, query: string) {
  const params = new URLSearchParams({ network, q: query });
  return { full: "/capabilities/x402-directory?" + params, csv: "/api/catalog?" + params + "&format=csv" };
}

export function catalogOrderLink(order: CatalogOrder) {
  const params = new URLSearchParams({ capability: order.capability, network: "hedera:testnet" });
  if (order.capability === "market-snapshot") params.set("pair", order.pair);
  return "/?" + params + "#request";
}

export type CatalogListing = {
  endpoint: string; method: string; network: CapabilityNetwork; asset: string; amountAtomic: string; description: string;
  scheme?: string; payTo?: string; sponsoredTransfer?: boolean; maxTimeoutSeconds?: number; operator?: string; mimeType?: string; reportedAt?: string; checkedAt?: string; order?: CatalogOrder;
  requestExample?: CatalogRequestExample;
  model?: string; priceNote?: string;
  priceEvidence: CatalogEvidence; priceSource?: string; sources: SourceReference[];
};

function decimalAmount(atomic: string, decimals: number) {
  const digits = atomic.padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction ? whole + "." + fraction : whole;
}

export function catalogPrice(listing: Pick<CatalogListing, "asset" | "network" | "amountAtomic">) {
  const { asset, network, amountAtomic } = listing;
  if (!/^\d{1,24}$/.test(amountAtomic)) return null;
  const testnet = network === "hedera:testnet";
  if (asset === "0.0.0") return decimalAmount(amountAtomic, 8) + (testnet ? " test HBAR" : " HBAR");
  if (asset === (testnet ? "0.0.429274" : "0.0.456858")) {
    return decimalAmount(amountAtomic, 6) + (testnet ? " test USDC" : " USDC");
  }
  return null;
}

const shellArg = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

export function catalogHttpsUrl(endpoint: string) {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function catalogUnsignedCommand(listing: Pick<CatalogListing, "endpoint" | "method" | "requestExample">) {
  const { endpoint, method, requestExample } = listing;
  const url = catalogHttpsUrl(endpoint);
  if (!requestExample || requestExample.method !== method || !url) return null;

  const args = ["curl", "--disable", "--globoff", "--proto '=https'", "--include", "--max-time 15"];
  if (requestExample.method === "POST") {
    args.push("--request POST", "--header 'Content-Type: application/json'", "--data-raw " + shellArg(requestExample.body));
  }
  return [...args, "--", shellArg(url.href)].join(" ");
}
