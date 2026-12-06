import { isScoutbookTask } from "./scoutbook-task";
import { marketAssets, type CapabilityNetwork } from "./capabilities";
import { isTextDraft, passageTask } from "./text-task";

export const excludesPaidWork = /\b(?:free only|for free|free of charge|(?:no|without) (?:any )?(?:fees?|charges?|payment|paid (?:steps?|sources?|services?|inputs?))|(?:do not|don['’]t|never) (?:pay|charge|spend|buy|purchase))\b/i;

export type RequestKind = "catalog" | "exchange-rate" | "web-search" | "order";

const catalogProduct = /\b(?:x\s*402|x\s*four\s*zero\s*two)\b/i;
const searchForCatalog = /\b(?:search (?:the )?(?:web|internet)|search online|browse (?:the )?web)\s+for\s+(?:any\s+|available\s+|paid\s+)?x\s*(?:402|four\s*zero\s*two)\s+(?:endpoints?|services?|suppliers?|listings?|directories|directory|catalog|apis?)\b/i;
const webSearchAction = /\b(?:search (?:the )?(?:web|internet)|search online|look up online|google(?: search)?|browse (?:the )?web|web search for)\b/i;
const serviceNoun = /\b(?:endpoints?|apis?|suppliers?|providers?|agents?|listings?|services?)\b/i;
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

const networkPrefix = /^(?:on|using|for) (?:hedera )?(mainnet|testnet),\s*/i;
const networkSuffix = /\s+(?:on|using|for) (?:hedera )?(mainnet|testnet)(?=[.!?]?$)/i;

export function requestNetworkHint(task: string): CapabilityNetwork | "both" | undefined {
  const lookups = splitTaskCommands(task);
  if (lookups) {
    const named = new Set(lookups.map(step => requestNetworkHint(step.command)).filter(Boolean));
    return named.has("both") || named.size > 1 ? "both"
      : named.has("hedera:mainnet") ? "hedera:mainnet" : named.has("hedera:testnet") ? "hedera:testnet" : undefined;
  }
  if (isRhizoRequest(task) || isTextDraft(task) || !!passageTask(task)) return;
  const explanation = explanationPrompt(task);
  // A network can be the subject of an explanation. Only a separate network qualifier selects the payment network.
  const trimmed = task.trim();
  const subject = explanation ? [networkPrefix.exec(trimmed)?.[1], networkSuffix.exec(trimmed)?.[1]].join(" ") : task;
  const words = subject.replace(/(?:https?:\/\/|site:)?\b(?:[\w-]+\.)+[a-z]{2,}(?:\/\S*)?/gi, " ");
  const testnet = /\btestnet\b/i.test(words);
  const mainnet = /\bmainnet\b/i.test(words);
  return testnet && mainnet ? "both" : testnet ? "hedera:testnet" : mainnet ? "hedera:mainnet" : undefined;
}

export function withoutRequestNetwork(task: string) {
  return task.trim().replace(networkPrefix, "").replace(networkSuffix, "");
}

export function explanationPrompt(task: string) {
  const question = withoutRequestNetwork(task);
  if (question.length > 1000 || !/^(?:(?:please|can you|could you)\s+)?(?:explain|describe|define|how (?:do|does)|why (?:do|does)|what(?:'s| is| are))\s+[\p{L}\p{N}]/iu.test(question)) return null;
  if (/[/@:;]|\b(?:today|current|now|live|latest|news|price|worth|availability|available|indexed|listed|fee conversion|(?:exchange|conversion) rate|search|research|sources?|citations?|website|account|wallet balance|my |then|send|pay|trade|buy|sell|forecast|alert|notify|deploy|build|attach(?:ed|ment)?)\b/i.test(question) ||
      /\b[\w-]+\.[a-z]{2,}\b|\b(?:and|also)\s+(?:compare|create|generate|write|find|look up|check|list|translate|show)\b/i.test(question)) return null;
  return question;
}

export function usesTextSupplier(task: string) {
  return isRhizoRequest(task) || isTextDraft(task) || Boolean(passageTask(task) || explanationPrompt(task) || generalTextPrompt(task));
}

// Open-ended text work ("Plan a 3-day Tokyo itinerary", "Write a haiku about ETH") that no specialised
// route claims. It is subcontracted to the approved Rhizo text supplier with a length limit, because
// Rhizo answers are capped at 4,096 tokens and an incomplete answer is rejected and refunded.
const needsLiveData = /\b(?:today|tonight|tomorrow|yesterday|current(?:ly)?|right now|live|latest|breaking|news|weather|stocks?|prices?|pricing|worth|exchange rates?|scores?|this (?:week|month|year)|market|snapshot)\b/i;
const sensitiveText = /\b(?:passwords?|passphrase|seed phrase|mnemonic|private keys?|secret keys?|api keys?|ssn|social security|credit card|cvv|bank account)\b/i;
const moneyAction = /\b(?:send|transfer|pay|buy|sell|trade|swap|deploy|withdraw|deposit|purchase|stake)\b/i;
const mediaOutput = /\b(?:draw|paint|render|images?|pictures?|photos?|logo|illustration|videos?|audio|voice|mp3|mp4|pdf|spreadsheet)\b/i;
export const generalTextInstruction = "Answer in plain text in at most 150 words, with no preamble. ";

export function generalTextPrompt(task: string) {
  if (isRhizoRequest(task) || isTextDraft(task) || passageTask(task) || explanationPrompt(task)) return null;
  const text = withoutRequestNetwork(task).replace(/\s+/g, " ").trim();
  if (text.length < 8 || text.length > 900 || text.split(" ").length < 3) return null;
  // A coin mentioned with a price word belongs to the market routes; "write a tweet about Hedera" is ordinary text work.
  if (requestKind(text) !== "order" || isScoutbookTask(text) || marketAssets.some(({ matches }) => matches.test(text)) &&
    /(?:\/|-)\s*usd\b|\b(?:prices?|pricing|quote|market|snapshot|volatility|cost|worth|trading at|how much|above|below|rate|value)\b/i.test(text)) return null;
  if (needsLiveData.test(text) || sensitiveText.test(text) || moneyAction.test(text) || mediaOutput.test(text) ||
      /https?:\/\/|\bx\s*402\b/i.test(text) || splitTaskCommands(text)) return null;
  if (/\b(?:audit|patch|fix|debug|refactor|compile|test)\b/i.test(text) &&
      /\b(?:code|solidity|smart contracts?|repository|repo)\b/i.test(text)) return null;
  return generalTextInstruction + text;
}

export function isRhizoRequest(task: string) {
  return /^\s*(?:ask rhizo|rhizo chat)\s*:/i.test(task);
}

export function requestKind(task: string): RequestKind {
  if (isRhizoRequest(task) || isTextDraft(task) || passageTask(task)) return "order";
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
  return requestKind(task) === "order" && (isScoutbookTask(task) || isRhizoRequest(task) || isTextDraft(task) || passageTask(task)?.hasSource === true || explanationPrompt(task) !== null || generalTextPrompt(task) !== null ||
    marketAssets.some(({ matches }) => matches.test(task)) &&
    (/(?:\/|-)\s*usd\b/i.test(task) || /\b(?:prices?|pricing|quote|market|snapshot|volatility|cost|worth|trading at|how much|above|below|over|under|higher than|lower than)\b/i.test(task)));
}

export function isFreeLookup(kind: RequestKind) {
  return kind === "catalog" || kind === "exchange-rate";
}

// Coordinate complete requests or known free deliverables. Keep supplier prompts and source passages intact.
const omittedLookup = /^(?:the\s+)?(?:hedera\s+)?(?:x\s*(?:402|four\s*zero\s*two)\s+(?:catalog|directory|listings?|(?:supplier|provider)\s+(?:catalog|directory))|(?:network\s+)?fee\s+(?:conversion|exchange)\s+rate)\b/i;
const lookupSeparator = /,?\s+(?:and(?:\s+(?:then|also))?|then|also|plus)\s+(?=(?:(?:please\s+)?(?:ask|browse|buy|check|compare|compress|condense|convert|create|define|deploy|describe|discover|explain|export|extract|fetch|filter|find|format|generate|get|give|list|look|make|merge|normalize|optimize|order|parse|produce|publish|remove|render|resize|review|rewrite|search|send|show|split|summari[sz]e|tell|transform|translate|upload|validate|write)\b|(?:the\s+)?(?:hedera\s+)?x\s*(?:402|four\s*zero\s*two)\s+(?:catalog|directory|listings?|(?:supplier|provider)\s+(?:catalog|directory))\b))|;\s*/i;

export function splitTaskCommands(task: string) {
  if (isRhizoRequest(task) || passageTask(task)) return null;
  // Comparing the prices of found suppliers remains part of one catalog lookup.
  if (requestKind(task) === "catalog" &&
      /\b(?:and|then|also)\s+compare\s+(?:their|the|these)\s+(?:prices?|costs?|fees?)\b/i.test(task)) return null;
  const parts = task.trim().split(lookupSeparator).map(part => part.trim());
  if (parts.length < 2 || !parts.every(part => part.length >= 2)) return null;
  const steps = parts.map((text, index) => {
    const command = index > 0 && omittedLookup.test(text) ? "Show " + text : text;
    return {
      task: text, command, kind: requestKind(command),
      dependent: /^(?:if|when|once|unless|after|before|depending)\b/i.test(text) || index > 0 &&
        /\b(?:(?:this|these|that|those|previous|first|prior|earlier|above)\s+(?:sources?|results?|data|rates?|outputs?|readings?)|(?:based on|using|with|from|explain|summari[sz]e|read)\s+(?:it|them|the (?:result|output|reading)|what you found))\b/i.test(text),
    };
  });
  return steps;
}

export function splitLookupRequest(task: string) {
  const steps = splitTaskCommands(task);
  return steps?.some(step => isFreeLookup(step.kind)) ? steps : null;
}
