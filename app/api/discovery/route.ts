import { admitPublicRequest, admissionResponse } from "@/server/public-admission";
import { isCapabilityNetwork } from "@/lib/capabilities";
import { catalogDomain, requestNetworkHint } from "@/lib/request-kind";
import { catalogListingsCsv, searchCatalog } from "@/server/catalog";
import { admitExternalDiscovery } from "@/server/discovery-budget";
import { interpretDiscoveryQuery } from "@/server/discovery-intent";
import { buildDiscoveryQuery } from "@/server/discovery-query";
import { readBoundedJson } from "@/server/request-json";
import { searchDiscoveryWeb } from "@/server/discovery-web";

export const runtime = "nodejs";
const headers = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
  const parsed = await readBoundedJson(request, 2048);
  if (parsed.status !== 200) return Response.json({ message: parsed.message }, { headers, status: parsed.status });
  const input = parsed.value;
  const query = typeof input.query === "string" ? input.query.trim() : "";
  const network = input.network;
  if (query.length < 2 || query.length > 240 || !isCapabilityNetwork(network) ||
      (input.includeWeb !== undefined && typeof input.includeWeb !== "boolean") ||
      (input.useAI !== undefined && typeof input.useAI !== "boolean")) {
    return Response.json({ message: "Choose a Hedera network and enter a public supplier query of 2–240 characters." }, { headers, status: 400 });
  }
  const named = requestNetworkHint(query);
  if (named && named !== network) {
    return Response.json({ message: "Search one Hedera network at a time. Match the network in your request to the selected network." }, { headers, status: 400 });
  }
  const scope = buildDiscoveryQuery(query);
  const includeWeb = input.includeWeb === true;
  // Older clients used the web flag to consent to both providers.
  const useAI = input.useAI === true || (input.useAI === undefined && includeWeb);
  if (catalogDomain(scope.task) || /(?:https?:\/\/|mailto:)/i.test(scope.task) ||
      ((includeWeb || useAI) && /@|(?:api[_ -]?key|access[_ -]?token|password|private key|seed phrase)\s*[:=]|\b(?:sk-|ghp_|fc-)[A-Za-z0-9_-]{12,}/i.test(scope.task))) {
    return Response.json({ message: "Search one public domain and keep credentials and private text out of supplier searches." }, { headers, status: 400 });
  }
  const admission = await admitPublicRequest("discovery", request);
  if (admission.kind !== "allowed") return admissionResponse(admission);
  const canInterpret = useAI && !scope.compound && Boolean(scope.task && process.env.TASKROUTE_DISCOVERY_LLM_API_KEY &&
    process.env.TASKROUTE_DISCOVERY_LLM_MODEL);
  const canSearchWeb = includeWeb && Boolean(process.env.TASKROUTE_FIRECRAWL_API_KEY);
  const paid = (canInterpret || canSearchWeb) && await admitExternalDiscovery(request);
  const webQuery = [scope.task, scope.domain && "site:" + scope.domain].filter(Boolean).join(" ");
  const [intent, webResult] = await Promise.all([
    paid && canInterpret ? interpretDiscoveryQuery(scope.task) : null,
    includeWeb ? searchDiscoveryWeb(webQuery.slice(0, 240), network, paid) : null,
  ]);
  const terms = [...new Set([...scope.terms, ...(intent?.interpreted ? intent.terms.map(term => scope.asset ? scope.asset + " " + term : term) : [])])].slice(0, 6);
  const filters = (terms.length ? terms : [""]).map(term => [scope.domain, term].filter(Boolean).join(" "));
  const indexed = await searchCatalog(network, filters).catch(() => ({
    available: false, partial: false, observedAt: null, sources: [], listings: [],
  }));
  const web = webResult ?? { state: "not_requested" as const, leads: [] };
  return Response.json({ network, query, terms, domain: scope.domain || undefined,
    interpreted: intent?.interpreted === true,
    interpretation: !useAI ? "not_requested" : intent?.interpreted ? "applied" : "fallback",
    paymentRequired: false,
    catalog: {
      available: indexed.available, partial: indexed.partial, observedAt: indexed.observedAt, sources: indexed.sources,
      offers: indexed.listings.length, listings: indexed.listings.slice(0, 25),
      csv: indexed.listings.length ? catalogListingsCsv(indexed.listings.slice(0, 250)) : undefined,
      exportedOffers: Math.min(indexed.listings.length, 250),
    },
    web,
  }, { headers, status: indexed.available || web.state === "available" ? 200 : 503 });
}
