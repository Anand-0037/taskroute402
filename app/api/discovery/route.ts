import { isCapabilityNetwork } from "@/lib/capabilities";
import { catalogDomain, requestNetworkHint } from "@/lib/request-kind";
import { catalogListingsCsv, searchCatalog } from "@/server/catalog";
import { admitExternalDiscovery } from "@/server/discovery-budget";
import { interpretDiscoveryQuery } from "@/server/discovery-intent";
import { buildDiscoveryQuery } from "@/server/discovery-query";
import { searchDiscoveryWeb } from "@/server/discovery-web";

export const runtime = "nodejs";
const headers = { "Cache-Control": "no-store" };

async function readInput(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw Error("Missing request");
  const decoder = new TextDecoder();
  let length = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 2048) throw Error("Request exceeds limit");
      text += decoder.decode(value, { stream: true });
    }
    const data: unknown = JSON.parse(text + decoder.decode());
    return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function POST(request: Request) {
  const input = await readInput(request).catch(() => ({} as Record<string, unknown>));
  const query = typeof input.query === "string" ? input.query.trim() : "";
  const network = input.network;
  if (query.length < 2 || query.length > 240 || !isCapabilityNetwork(network) ||
      (input.includeWeb !== undefined && typeof input.includeWeb !== "boolean")) {
    return Response.json({ message: "Choose a Hedera network and enter a public supplier query of 2–240 characters." }, { headers, status: 400 });
  }
  const named = requestNetworkHint(query);
  if (named && named !== network) {
    return Response.json({ message: "Search one Hedera network at a time. Match the network in your request to the selected network." }, { headers, status: 400 });
  }
  const scope = buildDiscoveryQuery(query);
  if (catalogDomain(scope.task) || /(?:https?:\/\/|mailto:)/i.test(scope.task) ||
      (input.includeWeb && /@|(?:api[_ -]?key|access[_ -]?token|password|private key|seed phrase)\s*[:=]|\b(?:sk-|ghp_|fc-)[A-Za-z0-9_-]{12,}/i.test(scope.task))) {
    return Response.json({ message: "Search one public domain and keep credentials and private text out of supplier searches." }, { headers, status: 400 });
  }
  const optedIn = input.includeWeb === true;
  const paid = optedIn && await admitExternalDiscovery();
  const webQuery = [scope.task, scope.domain && "site:" + scope.domain].filter(Boolean).join(" ");
  const [intent, webResult] = await Promise.all([
    paid && !scope.compound && scope.task ? interpretDiscoveryQuery(scope.task) : null,
    optedIn ? searchDiscoveryWeb(webQuery.slice(0, 240), network, paid) : null,
  ]);
  const terms = [...new Set([...scope.terms, ...(intent?.interpreted ? intent.terms.map(term => scope.asset ? scope.asset + " " + term : term) : [])])].slice(0, 6);
  const filters = (terms.length ? terms : [""]).map(term => [scope.domain, term].filter(Boolean).join(" "));
  const indexed = await searchCatalog(network, filters).catch(() => ({
    available: false, partial: false, observedAt: null, sources: [], listings: [],
  }));
  const web = webResult ?? { state: "not_requested" as const, leads: [] };
  return Response.json({ network, query, terms, domain: scope.domain || undefined,
    interpreted: intent?.interpreted === true, paymentRequired: false,
    catalog: {
      available: indexed.available, partial: indexed.partial, observedAt: indexed.observedAt, sources: indexed.sources,
      offers: indexed.listings.length, listings: indexed.listings.slice(0, 25),
      csv: indexed.listings.length ? catalogListingsCsv(indexed.listings.slice(0, 250)) : undefined,
      exportedOffers: Math.min(indexed.listings.length, 250),
    },
    web,
  }, { headers, status: indexed.available || web.state === "available" ? 200 : 503 });
}
