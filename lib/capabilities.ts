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
  description: `A recent ${marketAssetNames} price in USD, with the supplier and the time TaskRoute retrieved it.`,
  pairs: marketPairs,
  format: "Text",
  networks: [paymentNetwork],
  requiresPayment: true,
  exampleTask: "Get a current ETH/USD market snapshot",
} as const;

export const directoryExport = {
  id: "x402-directory",
  label: "Hedera x402 directory export",
  page: "/capabilities/x402-directory",
  description: "Download Blocky402 listings with endpoint, payment asset, and advertised price for the selected Hedera network.",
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

export const capabilities = [marketSnapshot, directoryExport, networkExchangeRate] as const;
export const capabilityResponse = {
  network: paymentNetwork,
  currency: paymentCurrency,
  networks: capabilityNetworks,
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
}, {
  capability: directoryExport,
  title: directoryExport.label,
  searchTitle: "Hedera x402 directory CSV | TaskRoute 402",
  searchDescription: directoryExport.description,
  inputs: "Choose Hedera testnet or mainnet.",
  output: "The CSV contains the listed endpoint, HTTP method when available, network, payment asset, atomic amount, and description. Listings do not confirm availability or settlement.",
}, {
  capability: networkExchangeRate,
  title: networkExchangeRate.label,
  searchTitle: "Hedera network exchange rate | TaskRoute 402",
  searchDescription: networkExchangeRate.description,
  inputs: "Choose Hedera testnet or mainnet.",
  output: "The result includes the network fee conversion in USD per HBAR and when Hedera's current rate expires. This conversion differs from a traded market price.",
}] as const;
