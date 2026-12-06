import { catalogDomain } from "../lib/request-kind";
import { catalogTaskQuery } from "./catalog";

const common = /\b(?:a|an|any|api|apis|app|apps|can|could|does|find|for|get|give|has|i|in|is|it|its|look|me|my|of|on|please|provider|search|service|services|someone|something|that|the|to|tool|up|want|which|who|with|would|you|need|hedera|testnet|mainnet|x402)\b/gi;
const capabilities = [
  { intent: /\b(?:transcrib\w*|transcript\w*|speech[\s-]+to[\s-]+text|stt)\b|\b(?:audio|recording)\b.{0,35}\b(?:text|captions|words)\b/i, terms: ["transcription", "speech to text"] },
  { intent: /\b(?:read aloud|narrat\w*|voiceovers?|text[\s-]+to[\s-]+speech|tts)\b/i, terms: ["text to speech", "voiceover"] },
  { intent: /\b(?:what.{0,20}worth|price|prices|snapshot|trading at|market data)\b/i, terms: ["price", "market data"] },
  { intent: /\b(?:chat|llm|language model|inference|completions?)\b/i, terms: ["chat completion", "inference"] },
  { intent: /\b(?:search the web|web search|public sources|search online|search api)\b/i, terms: ["web search", "search"] },
  { intent: /\b(?:image generation|draw|illustrat\w*|logos?|vector graphics?|svg)\b/i, terms: ["image", "svg"] },
  { intent: /\b(?:ugc|video generation|product video|text[\s-]+to[\s-]+video|video creation)\b/i, terms: ["video generation", "product video"] },
  { intent: /\b(?:ocr|extract text|scan.{0,15}document|read.{0,15}pdf)\b/i, terms: ["ocr", "document extraction"] },
];

export function buildDiscoveryQuery(query: string) {
  const match = catalogDomain(query);
  const domain = match?.[1].toLowerCase() ?? "";
  const task = match ? query.replace(match[0], " ") : query;
  const text = task.replace(/\s+/g, " ").trim();
  const catalogText = catalogTaskQuery(query)?.query ?? text;
  const literal = (domain ? catalogText.replace(domain, " ") : catalogText).replace(common, " ")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ").replace(/\s+/g, " ").trim().toLowerCase();
  const detected = capabilities.filter(({ intent }) => intent.test(text));
  const expanded = detected.length === 1 ? detected[0].terms : [];
  // Keep named asset constraints when relaxing natural-language market wording.
  const asset = /\b(?:btc|bitcoin|eth|ethereum|sol|solana|usdc|hbar)\b/i.exec(text)?.[0].toLowerCase();
  const symbols: Record<string, string> = { bitcoin: "btc", ethereum: "eth", solana: "sol" };
  const terms = [...new Set([literal, ...expanded.map(term => asset ? (symbols[asset] ?? asset) + " " + term : term)].filter(Boolean))];
  return { domain, task: text, terms, compound: detected.length > 1, asset: asset ? symbols[asset] ?? asset : undefined };
}
