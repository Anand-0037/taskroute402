import { maxMixedLookups, mixedWorkId } from "./mixed-work";
import { composedWorkId } from "./composed-work";
import { conditionalMarketExample, conditionalMarketId } from "./conditional-market";
import { scoutbookFeed } from "./scoutbook-task";

export const paymentNetwork = "hedera:testnet";
export const capabilityNetworks = [paymentNetwork, "hedera:mainnet"] as const;
export type CapabilityNetwork = typeof capabilityNetworks[number];

export function isCapabilityNetwork(value: unknown): value is CapabilityNetwork {
  return capabilityNetworks.some((network) => network === value);
}

export const paymentCurrency = "HBAR";

export const marketAssets = [
  { asset: "HBAR", matches: /\b(hbar|hedera)\b/i },
  { asset: "BTC", matches: /\b(btc|bitcoin)\b/i },
  { asset: "ETH", matches: /\b(eth|ethereum)\b/i },
  { asset: "SOL", matches: /\b(sol|solana)\b/i },
  { asset: "USDC", matches: /\busdc\b/i },
] as const;

export const marketAssetNames = new Intl.ListFormat("en", { type: "disjunction" })
  .format(marketAssets.map(({ asset }) => asset));
export const marketPairs = marketAssets.map(({ asset }) => `${asset}-USD` as const);
export const marketPairNames = new Intl.ListFormat("en", { type: "disjunction" })
  .format(marketPairs.map((pair) => pair.replace("-", "/")));

export const marketSnapshot = {
  id: "market-snapshot",
  label: "Market price snapshots",
  page: "/capabilities/market-snapshot",
  description: `A sourced ${marketAssetNames} price in USD, with supplier and retrieval time. BTC/USD has a tested Vouch route; other pairs depend on live supplier availability. Market observation time may be unavailable.`,
  pairs: marketPairs,
  format: "Text",
  networks: [paymentNetwork],
  requiresPayment: true,
  exampleTask: "Get a BTC/USD market snapshot",
} as const;

export const directoryExport = {
  id: "x402-directory",
  label: "Hedera x402 supplier search",
  page: "/capabilities/x402-directory",
  description: "Describe the service you need, search live Hedera catalogs and optional public leads, and export matched offers as CSV.",
  format: "CSV",
  networks: capabilityNetworks,
  requiresPayment: false,
  exampleTask: "Export the Hedera x402 directory as CSV",
} as const;

export const networkExchangeRate = {
  id: "network-exchange-rate",
  label: "Hedera network exchange rate",
  page: "/capabilities/network-exchange-rate",
  description: "Look up the HBAR-to-USD conversion Hedera uses for network fees, with its expiry and Mirror Node source.",
  format: "Text",
  networks: capabilityNetworks,
  requiresPayment: false,
  exampleTask: "Show the Hedera network exchange rate",
} as const;

export const rhizoChat = {
  id: "rhizo-chat", label: "Short text work", page: "/capabilities/rhizo-chat",
  description: "Order a short explanation, draft, summary, or translation from Rhizo on Hedera testnet.",
  format: "Text", networks: [paymentNetwork], requiresPayment: true,
  exampleTask: "Explain how a Merkle tree works in simple terms.",
} as const;

export const marketBrief = {
  id: "market-brief", label: "Market brief", page: "/capabilities/market-brief",
  description: "Buy a sourced market snapshot and a short explanation in one order.",
  format: "Text", networks: [paymentNetwork], requiresPayment: true, pairs: marketPairs,
  exampleTask: "Get a BTC/USD market brief",
} as const;

export const conditionalMarket = {
  id: conditionalMarketId, label: "Conditional price verification", page: "/capabilities/conditional-market-verification",
  description: "Check a BTC/USD threshold and buy a second reading only if the Kraken trade meets the condition.",
  format: "Text", networks: [paymentNetwork], requiresPayment: true, pairs: ["BTC-USD"], exampleTask: conditionalMarketExample,
} as const;

export function needsRhizoWorker(capability: string | undefined) {
  return capability === rhizoChat.id || capability === marketBrief.id;
}

export function scoutbookCheckoutEnabled() {
  return process.env.TASKROUTE_SCOUTBOOK_TESTNET === "true";
}

const rhizoEnabled = process.env.TASKROUTE_RHIZO_TESTNET === "true";
export const capabilities = [marketSnapshot, conditionalMarket, scoutbookFeed, directoryExport, networkExchangeRate, ...(rhizoEnabled ? [rhizoChat, marketBrief] : [])] as const;
export const lookupComposition = {
  id: "combined-lookups", networks: capabilityNetworks, requiresPayment: false, maximumSteps: 4,
} as const;

export const paidComposition = {
  id: composedWorkId, networks: [paymentNetwork], requiresPayment: true, maximumSteps: 2,
  dependentTextOperations: ["translate", "summarize"],
  dependentScoutbookOperation: "summarize",
} as const;

export const mixedComposition = {
  id: mixedWorkId, networks: [paymentNetwork], requiresPayment: true, maximumLookups: maxMixedLookups,
} as const;

export const capabilityResponse = {
  network: paymentNetwork,
  currency: paymentCurrency,
  networks: capabilityNetworks,
  quoteEndpoint: "/api/quote",
  planEndpoint: "/api/plan",
  discoveryEndpoint: "/api/discovery",
  lookupComposition,
  paidComposition,
  mixedComposition,
  capabilities,
} as const;

export const capabilityGuides = [{
  capability: marketSnapshot,
  title: "Crypto price snapshots on Hedera testnet",
  searchTitle: "Crypto USD snapshots on Hedera testnet | TaskRoute 402",
  searchDescription: `Request a USD market snapshot for ${marketAssetNames}. Get a live quote in test HBAR and retrieve the result with transaction links.`,
  inputs: `Request one of ${marketPairNames}. Historical prices, other quote currencies, and requests for a specific data source are outside this capability.`,
  output: "TaskRoute returns a text result with the pair, USD price, supplier and retrieval time. The result can include a reported source, hourly change or volatility. Retrieval time tells you when TaskRoute received the data. The result labels unavailable observation times. An explicitly stale or invalid observation is rejected.",
}, {
  capability: conditionalMarket,
  title: conditionalMarket.label,
  searchTitle: "Conditional BTC/USD verification | TaskRoute 402",
  searchDescription: conditionalMarket.description,
  inputs: "Enter a BTC/USD threshold, then choose a deadline and order limit.",
  output: "A timestamped Kraken reading and the condition result. Oracle7 is purchased only if the condition passes. The receipt explains what was purchased. It flags disagreement or missing, stale or more than 30 seconds apart observation times for review.",
}, {
  capability: scoutbookFeed,
  title: scoutbookFeed.label,
  searchTitle: "Open crypto contests and bounties | TaskRoute 402",
  searchDescription: "Order a short list of sourced crypto contests and bounties with deadlines on Hedera testnet.",
  inputs: "Ask for open crypto, web3 or blockchain opportunities. This route covers one general list without regional, prize or eligibility filters.",
  output: "Up to five ranked opportunities with source links, supplier-reported upcoming deadlines, the supplier name, and retrieval time. Check the original listing for eligibility and whether it still accepts entries.",
}, {
  capability: directoryExport,
  title: directoryExport.label,
  searchTitle: "Hedera x402 directory CSV | TaskRoute 402",
  searchDescription: directoryExport.description,
  inputs: "Choose Hedera testnet or mainnet.",
  output: "Results include endpoint, HTTP method when available, payment asset, atomic amount, and pricing evidence. An unsigned live challenge verifies offer terms only. It does not confirm execution or settlement.",
}, {
  capability: networkExchangeRate,
  title: networkExchangeRate.label,
  searchTitle: "Hedera network exchange rate | TaskRoute 402",
  searchDescription: networkExchangeRate.description,
  inputs: "Choose Hedera testnet or mainnet.",
  output: "The result includes the network fee conversion in USD per HBAR and when Hedera's current rate expires. This conversion differs from a traded market price.",
}, ...(rhizoEnabled ? [{
  capability: rhizoChat,
  title: rhizoChat.label,
  searchTitle: "Rhizo chat on Hedera testnet | TaskRoute 402",
  searchDescription: rhizoChat.description,
  inputs: "Ask for a short explanation or draft, paste a passage of up to 450 characters for a summary or translation, or ask any open-ended text question (ideas, plans, advice, short writing). Open-ended requests are answered in at most 150 words. Start with Ask Rhizo: to send a prompt verbatim. Use up to 1,000 characters of non-sensitive text. TaskRoute shares your prompt with Rhizo after payment.",
  output: "A short text answer and the buyer and supplier transaction references. One response with up to 1,024 output tokens.",
}, {
  capability: marketBrief,
  title: "Market brief on Hedera testnet",
  searchTitle: "Order a market brief on Hedera testnet | TaskRoute 402",
  searchDescription: marketBrief.description,
  inputs: "Ask for a USD market brief for one supported pair. TaskRoute quotes one price for the result.",
  output: "One sourced Oracle7 snapshot, a separately labeled Rhizo explanation, and both supplier transaction references. The explanation uses a few checked public market facts.",
}] : [])] as const;
