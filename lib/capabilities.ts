export const paymentNetwork = "hedera:testnet";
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
  description: `A recent ${marketAssetNames} price in USD, with the supplier and the time TaskRoute retrieved it.`,
  pairs: marketPairs,
  format: "Text",
  exampleTask: "Get a current ETH/USD market snapshot",
} as const;

export const capabilities = [marketSnapshot] as const;
export const capabilityResponse = {
  network: paymentNetwork,
  currency: paymentCurrency,
  quoteEndpoint: "/api/quote",
  capabilities,
} as const;

export const capabilityGuides = [{
  capability: marketSnapshot,
  title: "Crypto price snapshots on Hedera testnet",
  searchTitle: "Crypto USD snapshots on Hedera testnet | TaskRoute 402",
  searchDescription: `Request a USD market snapshot for ${marketAssetNames}. Get a live quote in test HBAR and retrieve the result with transaction links.`,
  inputs: `Request one of ${marketPairNames}. Historical prices, other quote currencies, and requests for a specific data source are outside this capability.`,
  output: "TaskRoute returns a text result with the pair, USD price, supplier and retrieval time. The result can include a reported source, hourly change or volatility. Retrieval time tells you when TaskRoute received the data. The source may omit the market observation time.",
}] as const;
