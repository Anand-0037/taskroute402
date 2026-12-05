import { isIP } from "node:net";
import { paymentNetwork, type CapabilityNetwork } from "../lib/capabilities";
import { catalogSources, type CatalogSource, type SourceOffer } from "./catalog-sources";
import { database } from "./orders";

const columns = ["endpoint", "method", "network", "asset", "amount_atomic", "description", "price_evidence", "sources"] as const;

export function catalogTaskQuery(task: string) {
  if (!/\bx\s*402\b|\bx\s*four\s*zero\s*two\b/i.test(task) ||
      !/\b(list|export|find|search|browse|catalog|directory|discover|show)\b/i.test(task)) return null;
  const domain = domainIn(task);
  const query = (domain ? task.replace(domain[0], " ") : task)
    .replace(/\bx\s*402\b|\bx\s*four\s*zero\s*two\b/gi, " ")
    .replace(/\b(list|export|find|search|browse|catalog|directory|discover|show|me|all|of|the|that|as|a|an|and|on|in|for|at|about|under|from|site|web|website|domain|available|hedera|testnet|mainnet|endpoints?|apis?|services?|listings?|accepts?|payments?|csv|please)\b/gi, " ");
  const terms = query.replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
  return { query: [domain?.[1]?.toLowerCase(), terms].filter(Boolean).join(" ").slice(0, 120),
    csv: /\bcsv\b/i.test(task) };
}

function cell(value: string) {
  const clean = value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 1000);
  const safe = /^[=+@-]/.test(clean) ? "'" + clean : clean;
  return '"' + safe.replaceAll('"', '""') + '"';
}

type SourceReference = Pick<CatalogSource, "name" | "url" | "evidence">;
type CatalogListing = {
  endpoint: string; method: string; network: CapabilityNetwork; asset: string; amountAtomic: string; description: string;
  scheme?: string; payTo?: string; operator?: string; mimeType?: string; reportedAt?: string;
  priceEvidence: SourceReference["evidence"]; sources: SourceReference[];
};
type SourceReport = SourceReference & { status: "ok" | "partial" | "unavailable"; offers: number };

function label(value: unknown, maxLength: number) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function listingFor(offer: SourceOffer, network: CapabilityNetwork, source: SourceReference): CatalogListing | null {
  const { resource, terms } = offer;
  if (typeof resource !== "string" || resource.length > 2048 || typeof terms !== "object" || !terms) return null;
  const endpoint = URL.parse(resource);
  const host = endpoint?.hostname.toLowerCase().replace(/\.$/, "") ?? "";
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      !host.includes(".") || isIP(host) || /\.(localhost|local|internal|test|invalid)$/.test(host)) return null;
  endpoint.hash = "";
  const payment = terms as Record<string, unknown>;
  if (payment.network !== network || typeof payment.asset !== "string" || !/^0\.0\.\d{1,16}$/.test(payment.asset) ||
      typeof payment.amount !== "string" || !/^\d{1,24}$/.test(payment.amount)) return null;
  const reportedAt = label(offer.reportedAt, 45);
  return {
    endpoint: endpoint.href, method: label(offer.method, 24).toUpperCase(), network, asset: payment.asset,
    amountAtomic: BigInt(payment.amount).toString(), description: label(offer.description, 500),
    operator: label(offer.operator, 120) || undefined, mimeType: label(offer.mimeType, 120) || undefined,
    scheme: label(payment.scheme, 24) || undefined, payTo: /^0\.0\.\d{1,16}$/.test(label(payment.payTo, 24)) ? label(payment.payTo, 24) : undefined,
    reportedAt: reportedAt && Number.isFinite(Date.parse(reportedAt)) ? new Date(reportedAt).toISOString() : undefined,
    priceEvidence: source.evidence, sources: [source],
  };
}

const searchAliases: Record<string, string[]> = {
  inference: ["llm", "chat completion"], llm: ["inference", "chat completion"],
  speech: ["tts", "voiceover"], tts: ["speech", "voiceover"], voiceover: ["tts", "speech"],
  image: ["svg", "illustration"], images: ["image", "svg"], crypto: ["btc", "eth", "hbar", "market"],
  price: ["quote", "market", "divergence"],
};

function domainIn(query: string) {
  return /(?<![a-z0-9_.-])(?:https?:\/\/|site:)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})(?![a-z0-9_-])(?:[/?#][^\s]*)?/i.exec(query);
}

function matches(listing: CatalogListing, query: string) {
  const domain = domainIn(query);
  if (domain) {
    const requestedHost = domain[1].toLowerCase();
    const offerHost = new URL(listing.endpoint).hostname.toLowerCase().replace(/\.$/, "");
    if (offerHost !== requestedHost && !offerHost.endsWith("." + requestedHost)) return false;
  }
  const text = [listing.endpoint, listing.method, listing.operator, listing.description, listing.mimeType].join(" ").toLowerCase();
  const words = (domain ? query.replace(domain[0], " ") : query).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.every(word => text.includes(word) || searchAliases[word]?.some(alias => text.includes(alias)));
}

const evidenceRank = { directory: 0, "operator-manifest": 1, "live-challenge": 2 } as const;

async function collectCatalog(network: CapabilityNetwork) {
  const sourceData = await Promise.all(catalogSources(network).map(async ({ read, ...source }) => {
    try {
      const { offers, complete } = await read();
      const listings = offers.map(offer => listingFor(offer, network, source)).filter(row => row !== null);
      const report: SourceReport = { ...source, status: complete ? "ok" : "partial", offers: listings.length };
      return { listings, report };
    } catch {
      const report: SourceReport = { ...source, status: "unavailable", offers: 0 };
      return { listings: [], report };
    }
  }));
  const listings = new Map<string, CatalogListing>();
  for (const { listings: available } of sourceData) {
    for (const row of available) {
      const compatibleKey = JSON.stringify([row.endpoint, row.method, row.asset, row.payTo, row.scheme]);
      const existing = listings.get(compatibleKey);
      if (!existing) {
        listings.set(compatibleKey, row);
        continue;
      }
      const winner = evidenceRank[row.priceEvidence] > evidenceRank[existing.priceEvidence] ? row : existing;
      const sources = [...existing.sources, ...row.sources.filter(source => !existing.sources.some(old => old.url === source.url))];
      listings.set(compatibleKey, { ...winner, sources });
    }
  }
  const sources = sourceData.map(({ report }) => report);
  return {
    observedAt: new Date().toISOString(),
    partial: sources.some(source => source.status !== "ok"),
    available: sources.some(source => source.status !== "unavailable"),
    sources, listings: [...listings.values()],
  };
}

type Snapshot = Awaited<ReturnType<typeof collectCatalog>>;
const inFlightRefreshes = new Map<CapabilityNetwork, Promise<Snapshot>>();
const hostedSnapshots = new Map<CapabilityNetwork, Snapshot>();

export async function refreshCatalog(network: CapabilityNetwork) {
  const pending = inFlightRefreshes.get(network);
  if (pending) return pending;
  const refresh = (async () => {
    const result = await collectCatalog(network);
    if (result.available && process.env.NODE_ENV === "production") hostedSnapshots.set(network, result);
    if (result.available && process.env.DATABASE_URL) {
      try {
        await (await database()).query(
          "INSERT INTO taskroute_catalog_snapshots (network,observed_at,snapshot) VALUES ($1,$2,$3::jsonb) " +
          "ON CONFLICT (network) DO UPDATE SET observed_at=EXCLUDED.observed_at,snapshot=EXCLUDED.snapshot " +
          "WHERE taskroute_catalog_snapshots.observed_at<EXCLUDED.observed_at",
          [network, result.observedAt, JSON.stringify(result)],
        );
      } catch {
        // The public discovery route can still return this observation while its storage is offline.
      }
    }
    return result;
  })().finally(() => inFlightRefreshes.delete(network));
  inFlightRefreshes.set(network, refresh);
  return refresh;
}

async function recentCatalog(network: CapabilityNetwork) {
  const remembered = hostedSnapshots.get(network);
  if (remembered && Date.now() - Date.parse(remembered.observedAt) < (remembered.partial ? 15_000 : 60_000)) return remembered;
  if (!process.env.DATABASE_URL) return null;
  try {
    const result = await (await database()).query<{ snapshot: Snapshot }>(
      "SELECT snapshot FROM taskroute_catalog_snapshots WHERE network=$1 AND observed_at > now() - interval '1 minute'",
      [network],
    );
    return result.rows[0]?.snapshot ?? null;
  } catch {
    return null;
  }
}

export async function searchCatalog(network: CapabilityNetwork, query = "") {
  const result = await recentCatalog(network) ?? await refreshCatalog(network);
  return { ...result, listings: result.listings.filter(listing => matches(listing, query)) };
}

export async function catalogCsv(network: CapabilityNetwork = paymentNetwork, query = "") {
  const { listings, ...coverage } = await searchCatalog(network, query);
  const rows = listings.map(listing => [listing.endpoint, listing.method, listing.network, listing.asset, listing.amountAtomic,
    listing.description, listing.priceEvidence, listing.sources.map(source => source.name).join(" / ")].map(cell).join(","));
  return { csv: [columns.join(","), ...rows].join("\r\n") + "\r\n", offers: rows.length, ...coverage };
}
