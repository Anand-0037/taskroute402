import { marketAssets, type CapabilityNetwork } from "./capabilities";
import { isTextDraft, passageTask } from "./text-task";

export type RequestKind = "catalog" | "exchange-rate" | "web-search" | "order";

const catalogProduct = /\b(?:x\s*402|x\s*four\s*zero\s*two)\b/i;
const searchForCatalog = /\b(?:search (?:the )?(?:web|internet)|search online|browse (?:the )?web)\s+for\s+(?:any\s+|available\s+|paid\s+)?x\s*(?:402|four\s*zero\s*two)\s+(?:endpoints?|services?|suppliers?|listings?|directories|directory|catalog|apis?)\b/i;
const webSearchAction = /\b(?:search (?:the )?(?:web|internet)|search online|look up online|google(?: search)?|browse (?:the )?web|web search for)\b/i;
const serviceNoun = /\b(?:endpoints?|apis?|suppliers?|providers?|listings?|services?)\b/i;
const technicalNoun = /\b(?:endpoints?|apis?)\b/i;
const discoveryQuestion = /^(?:(?:hey[, ]+|please\s+|(?:can|could|would)\s+you\s+(?:please\s+)?|on\s+(?:hedera\s+)?(?:testnet|mainnet)[,\s]+))*(?:list|export|find|search|browse|discover|show|give|check|which|what|where|who|are there|is there|do(?:es)?|i (?:want|need|would like) (?:a|the) (?:list|catalog|directory) of)\b/i;
const usingService = /\b(?:using|via|by (?:calling|using)|with (?:the|a|an))\s+(?:an?\s+|the\s+)?(?:paid\s+|x402\s+)?(?:apis?|endpoints?|providers?|suppliers?|services?)\b/i;
const hasService = /\b(?:has|have|offers?|offering|provides?|providing|supports?|hosts?|exposes?|serves?|lists?|available)\b/i;
const catalogShortcut = /^(?:hedera\s+)?x\s*(?:402|four\s*zero\s*two)\s+(?:catalog|directory|endpoints?|apis?|services?|suppliers?|listings?)\b/i;
const serviceScope = /\b(?:hedera|testnet|mainnet|paid|pay-per-call)\b/i;
const domainPattern = /(?<![a-z0-9_.@-])(?:https?:\/\/|site:)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})(?![a-z0-9_-])(?:[/?#][^\s]*)?/i;

export function catalogDomain(task: string) {
  return domainPattern.exec(task);
}

export function domainLookupClarification(task: string) {
  const match = catalogDomain(task);
  if (!match) return null;
  const withoutDomain = task.replace(match[0], " ").trim().replace(/[?.!]+$/, "").trim();
  const network = /\s+(?:on|in)\s+(?:hedera\s+)?(testnet|mainnet)$/i.exec(withoutDomain);
  const remainder = network ? withoutDomain.slice(0, network.index).trim() : withoutDomain;
  if (!/^(?:(?:please\s+)?(?:can you\s+|could you\s+)?(?:please\s+)?(?:look\s+up|look\s+into|check(?:\s+out)?|what\s+is|tell\s+me\s+about|find\s+out\s+about))?$/i.test(remainder)) return null;
  const host = match[1].toLowerCase();
  return {
    message: "Do you want to find paid API listings for " + host + "? TaskRoute can search its x402 sources. General web research is unavailable.",
    alternatives: [{ label: "Find API listings for " + host, task: "Find x402 endpoints at " + host + (network ? " on " + network[1].toLowerCase() : "") }],
  };
}

const exchangeRate = /\b(?:hedera|hbar)\b/i;
const feeQuery = /\b(?:network (?:exchange|conversion) rate|fee (?:conversion|exchange) rate|fee conversion)\b/i;

export function requestNetworkHint(task: string): CapabilityNetwork | "both" | undefined {
  if (isRhizoRequest(task) || isTextDraft(task) || !!passageTask(task)) return;
  const words = task.replace(/(?:https?:\/\/|site:)?\b(?:[\w-]+\.)+[a-z]{2,}(?:\/\S*)?/gi, " ");
  const testnet = /\btestnet\b/i.test(words);
  const mainnet = /\bmainnet\b/i.test(words);
  return testnet && mainnet ? "both" : testnet ? "hedera:testnet" : mainnet ? "hedera:mainnet" : undefined;
}

export function isRhizoRequest(task: string) {
  return /^\s*(?:ask rhizo|rhizo chat)\s*:/i.test(task);
}

export function requestKind(task: string): RequestKind {
  if (isRhizoRequest(task) || isTextDraft(task) || !!passageTask(task)) return "order";
  const domain = catalogDomain(task);
  const words = domain ? task.replace(domain[0], " ") : task;
  const asking = discoveryQuestion.test(words.trim());
  const hasServiceNoun = serviceNoun.test(words);
  const asksForOffering = hasServiceNoun &&
    (serviceScope.test(words) || hasService.test(words) && (Boolean(domain) || technicalNoun.test(words)));
  const asksAboutCatalog = catalogProduct.test(words) && (hasServiceNoun || /\b(?:catalog|directory|csv)\b/i.test(words) ||
    Boolean(domain) && /\baccepts?\b/i.test(words));
  const wantsCatalog = !usingService.test(words) && (catalogShortcut.test(words.trim()) || asking && (asksForOffering || asksAboutCatalog));
  // The requested product may itself be a web search API.
  if (!searchForCatalog.test(words) && (webSearchAction.test(words) || /\bweb search\b/i.test(words) && !wantsCatalog)) return "web-search";
  if (wantsCatalog) return "catalog";
  if (exchangeRate.test(task) && feeQuery.test(task)) return "exchange-rate";
  return "order";
}

export function mayNeedOrderBudget(task: string) {
  return requestKind(task) === "order" && (isRhizoRequest(task) || isTextDraft(task) || passageTask(task)?.hasSource === true ||
    marketAssets.some(({ matches }) => matches.test(task)) &&
    (/(?:\/|-)\s*usd\b/i.test(task) || /\b(?:prices?|pricing|quote|market|snapshot|volatility|cost|worth|trading at|how much|above|below|over|under|higher than|lower than)\b/i.test(task)));
}

export function hasCombinedLookup(task: string) {
  if (isRhizoRequest(task) || isTextDraft(task) || !!passageTask(task)) return false;
  const parts = task.split(/\s+(?:and(?: then)?|then|also|plus)\s+|;\s*/i);
  const lookupKinds = parts.map(requestKind).filter((kind) => kind === "catalog" || kind === "exchange-rate");
  return new Set(lookupKinds).size > 1 || parts.length > 1 && parts.some((part) => {
    const kind = requestKind(part);
    return kind === "catalog" || kind === "exchange-rate";
  }) && parts.some((part) => {
    const kind = requestKind(part);
    return kind === "web-search" ||
      (kind === "order" && /^(?:please\s+)?(?:ask|buy|compare|create|export|find|get|look|order|search|show|summari[sz]e|write)\b/i.test(part.trim()));
  });
}
