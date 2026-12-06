import type { CapabilityNetwork } from "../lib/capabilities";

type WebLead = { url: string; title: string; description: string };
type DiscoveryWeb = { state: "unconfigured" | "available" | "unavailable"; provider?: "firecrawl" | "github"; leads: WebLead[] };

const firecrawlEndpoint = "https://api.firecrawl.dev/v2/search";
const githubEndpoint = "https://api.github.com/search/repositories";
const maxResults = 5;
const maxResponseBytes = 64 * 1024;
const requestTimeout = 6_000;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function cleanText(value: unknown, limit: number) {
  return typeof value === "string"
    ? value.slice(0, limit * 2).replace(/\s+/gu, " ").replace(/[\u0000-\u001f\u007f]/gu, "").trim().slice(0, limit)
    : "";
}

function leadUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 2_048) return undefined;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return undefined;

  // Results are links for inspection. Avoid credentials, private-style hostnames and IP addresses.
  const host = url.hostname.replace(/\.$/, "");
  if (!/^(?:[a-z\d-]+\.)+[a-z][a-z\d-]+$/i.test(host) ||
      /(?:^|\.)(?:local|localhost|internal|invalid|test|example|onion)$/i.test(host)) return undefined;
  url.hostname = host;
  url.hash = "";
  return url.href;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing search response body");

  const decoder = new TextDecoder();
  let bytes = 0;
  let json = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) throw new Error("Search response exceeds the allowed size");
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return JSON.parse(json + decoder.decode());
}

async function requestSearch(url: string | URL, init?: RequestInit) {
  const response = await fetch(url, { ...init, redirect: "error", cache: "no-store",
    signal: AbortSignal.timeout(requestTimeout) });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Search provider unavailable");
  }
  return asObject(await readBoundedJson(response));
}

async function searchFirecrawl(key: string, topic: string, chain: string): Promise<WebLead[]> {
  const payload = await requestSearch(firecrawlEndpoint, {
    method: "POST",
    headers: { "Authorization": "Bearer " + key, "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ query: '"Hedera" "x402" ' + chain + " " + topic, sources: [{ type: "web" }],
      limit: maxResults, safe: true, domainTools: false, timeout: requestTimeout }),
  });
  const results = asObject(payload?.data)?.web;
  if (payload?.success !== true || !Array.isArray(results)) throw new Error("Search data is unavailable");

  const leads: WebLead[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    const page = asObject(result);
    const url = leadUrl(page?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    leads.push({ url, title: cleanText(page?.title, 180) || new URL(url).hostname,
      description: cleanText(page?.description, 360) });
    if (leads.length === maxResults) break;
  }
  return leads;
}

// Form an ordinary keyword search, with qualifiers chosen only by TaskRoute.
function githubTerms(topic: string) {
  const words = topic.toLowerCase().match(/[a-z0-9][a-z0-9.-]{1,48}/g) ?? [];
  const ignored = new Set(["and", "are", "find", "for", "from", "hedera", "list", "mainnet", "not", "offering", "on",
    "or", "providers", "search", "services", "suppliers", "testnet", "the", "with", "x402"]);
  return [...new Set(words.map(word => word.replace(/[.-]+$/, "")).filter(word => word && !ignored.has(word)))].slice(0, 6);
}

async function searchGitHub(topic: string, chain: string): Promise<WebLead[]> {
  const url = new URL(githubEndpoint);
  url.searchParams.set("q", ["x402", "hedera", chain, ...githubTerms(topic), "in:readme", "archived:false"].join(" "));
  url.searchParams.set("per_page", String(maxResults));
  const payload = await requestSearch(url, {
    headers: { "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "TaskRoute402" },
  });
  if (!Array.isArray(payload?.items)) throw new Error("Repository search data is unavailable");

  const leads: WebLead[] = [];
  const seen = new Set<string>();
  for (const item of payload.items) {
    const repo = asObject(item);
    const name = cleanText(repo?.full_name, 180);
    if (!/^[\w.-]+\/[\w.-]+$/.test(name) || name.split("/").some(part => part === "." || part === "..") ||
        repo?.private === true || repo?.archived === true || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    leads.push({ url: "https://github.com/" + name, title: name, description: cleanText(repo?.description, 360) });
    if (leads.length === maxResults) break;
  }
  return leads;
}

export async function searchDiscoveryWeb(query: string, network: CapabilityNetwork, allowFirecrawl = false): Promise<DiscoveryWeb> {
  const topic = cleanText(query, 180);
  if (!topic) return { state: "unconfigured", leads: [] };

  const chain = network === "hedera:testnet" ? "testnet" : "mainnet";
  const key = allowFirecrawl ? process.env.TASKROUTE_FIRECRAWL_API_KEY?.trim() : undefined;
  if (key) {
    try {
      return { state: "available", provider: "firecrawl", leads: await searchFirecrawl(key, topic, chain) };
    } catch {
      // GitHub provides a narrower public search when Firecrawl cannot be reached.
    }
  }
  try {
    return { state: "available", provider: "github", leads: await searchGitHub(topic, chain) };
  } catch {
    return { state: "unavailable", provider: "github", leads: [] };
  }
}
