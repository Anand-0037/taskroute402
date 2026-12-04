export const capabilities = [
  {
    id: "market-snapshot",
    label: "Market price snapshots",
    description: "A recent HBAR, BTC, ETH, SOL, or USDC price in USD, with the supplier and the time TaskRoute retrieved it.",
    format: "Text",
  },
] as const;
