export const mixedWorkId = "mixed-work";
export const maxMixedLookups = 3;
export const maxMixedCatalogOffers = 200;
const maxCatalogChars = 256 * 1024;
const testnet = "hedera:testnet";
const mirrorSource = "https://testnet.mirrornode.hedera.com/api/v1/network/exchangerate";

export type MixedLookupStep = { kind: "exchange-rate" } |
  { kind: "catalog" | "catalog-search"; query: string };

export type MixedLookupResult = { kind: "exchange-rate"; network: typeof testnet;
  usdPerHbar: string; expiresAt: string; source: string } |
  { kind: "catalog" | "catalog-search"; network: typeof testnet; query: string;
    offers: number; partial: boolean; csv: string };

function asRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

export function readMixedLookups(input: unknown): MixedLookupStep[] | null {
  if (!Array.isArray(input) || !input.length || input.length > maxMixedLookups) return null;
  const steps: MixedLookupStep[] = [];
  for (const entry of input) {
    const step = asRecord(entry);
    if (!step) return null;
    const { kind, query } = step;
    if (kind === "exchange-rate" && Object.keys(step).length === 1) steps.push({ kind });
    else if ((kind === "catalog" || kind === "catalog-search") && Object.keys(step).length === 2 &&
        typeof query === "string" && query.length <= 120 && !/[\x00-\x1f\x7f]/.test(query)) steps.push({ kind, query });
    else return null;
  }
  return new Set(steps.map(step => JSON.stringify(step))).size === steps.length ? steps : null;
}

export function mixedLookupsMatch(plan: unknown, results: unknown): results is MixedLookupResult[] {
  const steps = readMixedLookups(plan);
  if (!steps || !Array.isArray(results) || results.length !== steps.length) return false;
  return steps.every((step, index) => {
    const result = asRecord(results[index]);
    if (!result || result.network !== testnet || result.kind !== step.kind) return false;
    if (step.kind === "exchange-rate") return typeof result.usdPerHbar === "string" &&
      /^\d+\.\d{8}$/.test(result.usdPerHbar) && Number(result.usdPerHbar) > 0 &&
      typeof result.expiresAt === "string" && Number.isFinite(Date.parse(result.expiresAt)) && result.source === mirrorSource;
    const { query, offers, partial, csv } = result;
    return query === step.query && typeof offers === "number" && Number.isInteger(offers) &&
      offers >= 0 && offers <= maxMixedCatalogOffers && typeof partial === "boolean" &&
      typeof csv === "string" && csv.length <= maxCatalogChars && csv.startsWith("endpoint,method,network,asset,") &&
      csv.endsWith("\r\n") && csv.split("\r\n").length === offers + 2;
  });
}
