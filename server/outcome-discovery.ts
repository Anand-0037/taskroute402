import { isFreeLookup, splitTaskCommands } from "../lib/request-kind";
import type { ComposedPaidStep } from "../lib/composed-work";
import type { CapabilityNetwork } from "../lib/capabilities";
import { catalogPrice, type CatalogListing } from "../lib/catalog-listing";
import { searchCatalog } from "./catalog";

type OutcomeListing = { name: string; description: string; endpoint: string; price: string; source: string };
type OutcomeStep = { query: string; offers: number; listings: OutcomeListing[] };
type CatalogTopic = { query: string; aliases: readonly string[] };
type SearchCatalog = (network: CapabilityNetwork, terms: readonly string[]) => Promise<{
  available: boolean; partial: boolean; listings: readonly CatalogListing[];
}>;

export type OutcomeDiscovery = {
  network: CapabilityNetwork;
  state: "available" | "unavailable";
  partial: boolean;
  steps: OutcomeStep[];
};

// Common outcomes map to fixed topics. The catalog matches terms in-process.
const topics = [
  { query: "video generation", aliases: ["video generation", "text to video", "product video", "ugc video"],
    intent: /\b(?:ugc|animate|(?:generate|create|make|produce|render)\b.{0,45}\b(?:videos?|films?|clips?)|(?:videos?|films?|clips?)\s+(?:generation|creation))\b/i },
  { query: "transcription", aliases: ["transcription", "speech to text", "subtitle", "captions"],
    intent: /\b(?:caption(?:s|ed|ing)?|subtitles?|transcrib\w*|transcri(?:pt|ption)\w*|speech[\s-]+to[\s-]+text|stt)\b/i },
  { query: "text to speech", aliases: ["text to speech", "voiceover", "tts"],
    intent: /\b(?:voice[\s-]?overs?|narrat\w*|text[\s-]+to[\s-]+speech|tts|read aloud)\b/i },
  { query: "OCR", aliases: ["ocr", "document extraction", "extract text", "document parsing"],
    intent: /\b(?:ocr|extract.{0,30}text.{0,30}(?:pdf|scan|document|image)|(?:scan|read|parse).{0,25}(?:pdf|document))\b/i },
  { query: "presentation", aliases: ["presentation", "slide deck", "slides"],
    intent: /\b(?:presentations?|slide(?:[\s-]+decks?|s)|pitch[\s-]+decks?|powerpoint)\b/i },
  { query: "web search", aliases: ["web search", "search engine", "internet search", "search api"],
    intent: /\b(?:web search|search (?:the )?(?:web|internet)|search online|find.{0,30}(?:public sources|online)|research online|browse (?:the )?web)\b/i },
  { query: "image generation", aliases: ["image generation", "text to image", "illustration", "svg"],
    intent: /\b(?:text[\s-]+to[\s-]+image|image\s+generation|(?:generate|create|make|draw|render)\b.{0,45}\b(?:images?|illustrat\w*|logos?|artwork|svg))\b/i },
] as const;

const genericAction = /^(?:(?:can|could|would) you |i (?:want|need) (?:to |you to )?|please )*(?:compress|convert|remove|resize|crop|upscale|clean|filter|deduplicate|merge|split|render|transform|normalize|format|translate|summarize|extract|validate|parse|generate|create|rewrite|reduce|optimize|check|review)\b/i;
const privateOrExternalAction = /(?:https?:\/\/|www\.|@|\b(?:[a-z\d-]+\.)+[a-z]{2,}\b|\b(?:api[\s_-]*(?:key|token)|access[\s_-]*token|private[\s_-]*key|password|passphrase|seed phrase|authorization|credential|secret)\b|\b(?:sk-|ghp_|fc-)[a-z\d_-]{8,}|\b(?:transfer|deposit|withdraw|stake|send|publish|upload|exploit|bypass)\b)/i;
const marketOrPurchase = /\b(?:btc|bitcoin|eth|ethereum|hbar|sol|solana|usdc|usdt|crypto|wallet|price|quote|trade|trading|swap|buy|sell|funds|market|purchase|arbitrage)\b|[$€₹£]/i;
const filler = new Set(["a", "an", "the", "my", "this", "these", "of", "on", "in", "for", "to", "from", "with", "and", "or", "make", "me", "as", "into", "any"]);
const maxSteps = 4;
const maxListings = 3;

function genericTopic(task: string): CatalogTopic | null {
  const brief = task.trim();
  if (!brief || brief.length > 140 || (privateOrExternalAction.test(brief) || marketOrPurchase.test(brief)) || /[;\r\n]|\b(?:and then|then|as well as|also|if|when|using the result)\b/i.test(brief)) return null;
  const action = genericAction.exec(brief);
  if (!action) return null;
  const verb = action[0].trim().split(/\s+/).at(-1)!.toLowerCase();
  const subject = brief.slice(action[0].length).replace(/\bon (?:hedera )?(?:testnet|mainnet)[.?!]?$/i, "");
  if (!/^[ a-z-]+[.?!]?$/i.test(subject)) return null;
  const keywords = subject.toLowerCase().match(/[a-z]+/g)?.filter(word => !filler.has(word)) ?? [];
  if (!keywords.length || keywords.length > 4) return null;
  return { query: "Requested work", aliases: [[verb, ...keywords].join(" ")] };
}

function describeListing(listing: CatalogListing): OutcomeListing | null {
  const endpoint = URL.parse(listing.endpoint);
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password) return null;
  const reportedBy = listing.priceSource ?? listing.sources.map(source => source.name).join(" / ");
  const evidence = listing.priceEvidence === "live-challenge" && listing.checkedAt ? "Unsigned 402 checked" : "Advertised terms";
  return {
    name: listing.operator || endpoint.hostname,
    description: listing.description,
    endpoint: endpoint.href,
    price: listing.priceNote ?? catalogPrice(listing) ?? listing.amountAtomic + " atomic units of " + listing.asset,
    source: reportedBy ? evidence + " · " + reportedBy : evidence,
  };
}

const searchIndex: SearchCatalog = (network, terms) => searchCatalog(network, terms, "index");

const replacementTopics: Record<ComposedPaidStep["provider"], readonly string[]> = {
  oracle7: ["market price", "price feed", "exchange rate"],
  rhizo: ["chat completion", "text generation", "llm inference"],
  scoutbook: ["bounty feed", "crypto opportunities", "hackathon listing"],
};

export function findSubcontractLeads(steps: readonly Pick<ComposedPaidStep, "provider">[],
  unavailableSteps: readonly number[], network: CapabilityNetwork, search = searchIndex) {
  return searchTopics(unavailableSteps.map(position => ({
    query: "Step " + position, aliases: replacementTopics[steps[position - 1].provider],
  })), network, search);
}

export async function findOutcomeSuppliers(
  task: string, network: CapabilityNetwork, search = searchIndex,
): Promise<OutcomeDiscovery | undefined> {
  const commands = splitTaskCommands(task);
  const tasks = commands ? commands.filter(step => !isFreeLookup(step.kind)).map(step => step.command) : [task];
  const wanted: CatalogTopic[] = [];
  const seen = new Set<string>();
  const allowLiteralFiltering = !privateOrExternalAction.test(task);
  for (const [index, text] of tasks.entries()) {
    const relevant: CatalogTopic[] = topics.filter(topic => topic.intent.test(text));
    const fallback = relevant.length || !allowLiteralFiltering ? null : genericTopic(text);
    if (fallback) relevant.push({ ...fallback, query: commands ? "Requested step " + (index + 1) : fallback.query });
    for (const topic of relevant) {
      const key = topic.aliases.join(" ");
      if (seen.has(key)) continue;
      seen.add(key);
      wanted.push(topic);
    }
  }
  if (!wanted.length) return undefined;
  return searchTopics(wanted, network, search);
}

async function searchTopics(wanted: readonly CatalogTopic[], network: CapabilityNetwork, search: SearchCatalog): Promise<OutcomeDiscovery> {
  const searches = await Promise.allSettled(wanted.slice(0, maxSteps).map(async ({ query, aliases }) => {
    const catalog = await search(network, aliases);
    if (!catalog.available) return null;
    const listings = catalog.listings.flatMap(listing => {
      if (listing.network !== network) return [];
      const described = describeListing(listing);
      return described ? [described] : [];
    });
    return { partial: catalog.partial, step: { query, offers: listings.length, listings: listings.slice(0, maxListings) } };
  }));

  const steps: OutcomeStep[] = [];
  let partial = wanted.length > maxSteps;
  for (const result of searches) {
    if (result.status === "fulfilled" && result.value) {
      steps.push(result.value.step);
      partial ||= result.value.partial;
    } else {
      partial = true;
    }
  }
  return { network, state: steps.length ? "available" : "unavailable", partial: steps.length > 0 && partial, steps };
}
