import { scoutbookFeed } from "../lib/scoutbook-task";
import { scoutbookEndpoint, scoutbookPayTo, scoutbookSpendCap } from "./scoutbook";
import { isIP } from "node:net";
import { marketPairs, paymentNetwork, scoutbookCheckoutEnabled, type CapabilityNetwork } from "../lib/capabilities";
import { catalogSources, type SourceOffer } from "./catalog-sources";
import type { CatalogListing, CatalogOrder, SourceReference } from "../lib/catalog-listing";
import { database } from "./orders";
import { catalogDomain, requestKind } from "../lib/request-kind";

import { supplierAsset, supplierPayTo, supplierPriceCap } from "./worker-supplier";
import { rhizoPayTo, rhizoSpendCap } from "./rhizo";
import { vouchAsset, vouchRecipient } from "./vouch";

const columns = ["endpoint", "method", "network", "asset", "amount_atomic", "description", "price_evidence", "sources", "source_reported_at", "unsigned_402_checked_at", "price_source"] as const;

export function catalogTaskQuery(task: string) {
  if (requestKind(task) !== "catalog") return null;
  const domain = catalogDomain(task);
  const contextDomain = domain && !domain[0].toLowerCase().startsWith("site:") && /\bfor\s*$/i.test(task.slice(0, domain.index));
  const query = (domain ? task.replace(domain[0], " ") : task)
    .replace(/^\s*(?:search (?:the )?web for|search for|search)\b/i, " ")
    .replace(/^\s*(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:check(?:\s+(?:whether|if))?|tell\s+me\s+(?:whether|if))\b/i, " ")
    .replace(/\bx\s*402\b|\bx\s*four\s*zero\s*two\b/gi, " ")
    .replace(/\b(list|export|find|browse|catalog|directory|discover|show|me|all|of|the|that|as|a|an|and|on|in|for|at|about|under|from|site|website|domain|available|hedera|testnet|mainnet|endpoints?|apis?|services?|suppliers?|providers?|agents?|listings?|accept(?:s|ing|ed)?|payments?|using|support(?:s|ing)?|which|what|where|who|do|does|is|are|there|can|could|would|you|i|want|need|would like|any|paid|has|have|offers?|offering|provides?|providing|hosts?|exposes?|serves?|give|format|csv|please|one|two|three|four|five|generate|compare|their|prices?)\b/gi, " ");
  const terms = query.replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
  return { query: [contextDomain && terms ? "" : domain?.[1]?.toLowerCase(), terms].filter(Boolean).join(" ").slice(0, 120),
    csv: /\bcsv\b/i.test(task) };
}

function cell(value: string) {
  const clean = value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 1000);
  const safe = /^[=+@-]/.test(clean) ? "'" + clean : clean;
  return '"' + safe.replaceAll('"', '""') + '"';
}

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
  const extra = payment.extra as Record<string, unknown> | null | undefined;
  const reportedAt = label(offer.reportedAt, 45);
  const observedMethod = label(offer.method, 24).toUpperCase();
  const method = /^(GET|POST|HEAD|PUT|PATCH|DELETE|OPTIONS)$/.test(observedMethod) ? observedMethod : "";
  return {
    endpoint: endpoint.href, method, network, asset: payment.asset,
    requestExample: offer.requestExample?.method === method ? offer.requestExample : undefined,
    amountAtomic: BigInt(payment.amount).toString(), description: label(offer.description, 500),
    operator: label(offer.operator, 120) || undefined, mimeType: label(offer.mimeType, 120) || undefined,
    sponsoredTransfer: extra?.feePayer === "0.0.7162784" && (extra.assetTransferMethod === undefined || extra.assetTransferMethod === "cryptoTransfer"),
    maxTimeoutSeconds: typeof payment.maxTimeoutSeconds === "number" && Number.isSafeInteger(payment.maxTimeoutSeconds) ? payment.maxTimeoutSeconds : undefined,
    scheme: label(payment.scheme, 24) || undefined, payTo: /^0\.0\.\d{1,16}$/.test(label(payment.payTo, 24)) ? label(payment.payTo, 24) : undefined,
    checkedAt: source.evidence === "live-challenge" ? offer.checkedAt : undefined,
    reportedAt: reportedAt && Date.parse(reportedAt) <= Date.now() ? new Date(reportedAt).toISOString() : undefined,
    model: label(offer.model, 160) || undefined, priceNote: label(offer.priceNote, 160) || undefined,
    priceEvidence: source.evidence, priceSource: source.name, sources: [source],
  };
}

const searchAliases: Record<string, string[]> = {
  inference: ["llm", "chat completion"], llm: ["inference", "chat completion"],
  speech: ["tts", "voiceover"], tts: ["speech", "voiceover"], voiceover: ["tts", "speech"],
  image: ["svg", "illustration"], images: ["image", "svg"], crypto: ["btc", "eth", "hbar", "market"],
  price: ["quote", "market", "divergence"],
};

function matches(listing: CatalogListing, query: string) {
  const domain = catalogDomain(query);
  if (domain) {
    const requestedHost = domain[1].toLowerCase();
    const offerHost = new URL(listing.endpoint).hostname.toLowerCase().replace(/\.$/, "");
    if (offerHost !== requestedHost && !offerHost.endsWith("." + requestedHost)) return false;
  }
  const text = [listing.endpoint, listing.method, listing.operator, listing.model, listing.description, listing.mimeType].join(" ").toLowerCase();
  let remaining = domain ? query.replace(domain[0], " ") : query;
  // Keep the two directions distinct even when a listing uses a short name.
  const speechTasks = [
    /\b(?:speech[\s-]+to[\s-]+text|stt|transcription)\b/i,
    /\b(?:text[\s-]+to[\s-]+speech|tts|voiceover)\b/i,
  ];
  for (const phrase of speechTasks) {
    if (phrase.test(remaining)) {
      if (!phrase.test(text)) return false;
      remaining = remaining.replace(phrase, " ");
    }
  }
  const words = remaining.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.every(word => text.includes(word) || searchAliases[word]?.some(alias => text.includes(alias)));
}

const evidenceRank = { directory: 0, "operator-manifest": 1, "live-challenge": 2 } as const;

async function collectCatalog(network: CapabilityNetwork, includeLiveChecks = true) {
  const sourcesToRead = catalogSources(network).filter(source => includeLiveChecks || (source.evidence !== "live-challenge" && !source.supplierHosted));
  const sourceData = await Promise.all(sourcesToRead.map(async ({ read, name, url, evidence }) => {
    const source = { name, url, evidence };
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
      const compatibleKey = JSON.stringify([row.endpoint, row.method, row.asset, row.payTo, row.scheme, row.model ?? ""]);
      const existing = listings.get(compatibleKey);
      if (!existing) {
        listings.set(compatibleKey, row);
        continue;
      }
      const winner = evidenceRank[row.priceEvidence] > evidenceRank[existing.priceEvidence] ? row : existing;
      const sources = [...existing.sources, ...row.sources.filter(source => !existing.sources.some(old => old.url === source.url))];
      listings.set(compatibleKey, { ...winner, requestExample: winner.requestExample ?? existing.requestExample ?? row.requestExample, sources });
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
const inFlightIndexRefreshes = new Map<CapabilityNetwork, Promise<Snapshot>>();
const hostedSnapshots = new Map<CapabilityNetwork, Snapshot>();
const lastAvailable = new Map<CapabilityNetwork, { observedAt: string; partial: boolean }>();

export function catalogRecentlyAvailable(network: CapabilityNetwork): boolean {
  const observed = lastAvailable.get(network);
  if (!observed) return false;
  const age = Date.now() - Date.parse(observed.observedAt);
  return age >= 0 && age < (observed.partial ? 15_000 : 60_000);
}

export async function refreshCatalog(network: CapabilityNetwork) {
  const pending = inFlightRefreshes.get(network);
  if (pending) return pending;
  const refresh = (async () => {
    const result = await collectCatalog(network);
    if (result.available) {
      lastAvailable.set(network, { observedAt: result.observedAt, partial: result.partial });
    }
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

// Link only supported tasks. The order flow checks fresh terms before quoting.
export function catalogOrder(listing: CatalogListing): CatalogOrder | undefined {
  if (listing.network !== paymentNetwork || listing.scheme !== "exact" || !listing.sponsoredTransfer || listing.mimeType !== "application/json" ||
      !listing.maxTimeoutSeconds || listing.maxTimeoutSeconds < 30 || listing.maxTimeoutSeconds > 300 || !/^[1-9]\d{0,23}$/.test(listing.amountAtomic)) return;
  const amount = BigInt(listing.amountAtomic);
  if (listing.method === "POST" && process.env.TASKROUTE_RHIZO_TESTNET === "true" &&
      listing.endpoint === "https://api.rhizo.reza.dev/v1/chat/completions" &&
      listing.payTo === rhizoPayTo && listing.maxTimeoutSeconds === 300 && listing.asset === supplierAsset && amount <= rhizoSpendCap) return { capability: "rhizo-chat" };
  if (listing.method !== "GET") return;
  if (scoutbookCheckoutEnabled() && listing.endpoint === scoutbookEndpoint && listing.payTo === scoutbookPayTo &&
      listing.asset === supplierAsset && listing.maxTimeoutSeconds === 300 && amount <= scoutbookSpendCap) {
    return { capability: scoutbookFeed.id };
  }
  if (listing.payTo === supplierPayTo && listing.maxTimeoutSeconds <= 120 && listing.asset === supplierAsset && amount <= BigInt(supplierPriceCap)) {
    const pair = marketPairs.find(pair => listing.endpoint === "https://oracle7-production.up.railway.app/quote/" + pair);
    if (pair) return { capability: "market-snapshot", pair };
  }
  if (process.env.TASKROUTE_VOUCH_FALLBACK === "true" && listing.endpoint === "https://usevouch.fly.dev/v1/price?pair=BTC-USD" &&
      listing.payTo === vouchRecipient && listing.asset === vouchAsset && amount <= 4_000n) return { capability: "market-snapshot", pair: "BTC-USD" };
}

function refreshCatalogIndex(network: CapabilityNetwork) {
  const pending = inFlightRefreshes.get(network) ?? inFlightIndexRefreshes.get(network);
  if (pending) return pending;
  const refresh = collectCatalog(network, false).finally(() => inFlightIndexRefreshes.delete(network));
  inFlightIndexRefreshes.set(network, refresh);
  return refresh;
}

export async function searchCatalog(network: CapabilityNetwork, query: string | readonly string[] = "",
  sources: "all" | "index" = "all") {
  const result = await recentCatalog(network) ?? await (sources === "index" ? refreshCatalogIndex(network) : refreshCatalog(network));
  const queries = typeof query === "string" ? [query] : query;
  const ranked = result.listings.flatMap(listing => {
    const rank = queries.findIndex(term => matches(listing, term));
    return rank < 0 ? [] : [{ listing, rank }];
  });
  ranked.sort((a, b) => a.rank - b.rank);
  return { ...result, listings: ranked.map(({ listing }) => ({ ...listing, order: catalogOrder(listing) })) };
}

export function catalogListingsCsv(listings: readonly CatalogListing[]) {
  const rows = listings.map(listing => [listing.endpoint, listing.method, listing.network, listing.asset, listing.amountAtomic,
    listing.description, listing.priceEvidence, listing.sources.map(source => source.name).join(" / "), listing.reportedAt ?? "", listing.checkedAt ?? "", listing.priceSource ?? ""].map(cell).join(","));
  return [columns.join(","), ...rows].join("\r\n") + "\r\n";
}

export async function catalogCsv(network: CapabilityNetwork = paymentNetwork, query = "") {
  const { listings, ...coverage } = await searchCatalog(network, query);
  return { csv: catalogListingsCsv(listings), offers: listings.length, ...coverage };
}
