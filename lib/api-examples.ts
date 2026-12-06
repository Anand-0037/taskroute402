import { capabilityResponse, marketSnapshot, paymentCurrency, paymentNetwork } from "./capabilities";

const quoteId = "00000000-0000-4000-8000-000000000001";
const buyerTransaction = "0.0.1234-1700000000-123456789";
const supplierTransaction = "0.0.5678-1700000001-123456789";

export const quoteInput = {
  task: marketSnapshot.exampleTask,
  maxPrice: "0.05",
  deadline: "hour",
} as const;

export const nativeInput = { accountId: "0.0.1234" };
export const evmPrepareInput = {
  prepare: true,
  from: "0x" + "0".repeat(39) + "2",
  proof: "a".repeat(64),
  signature: "<result of MetaMask personal_sign>",
} as const;
export const evmPreparation = {
  to: "0x" + "0".repeat(39) + "1",
  value: "0x470de4df820000",
  expiresAt: "2026-12-05T12:01:40.000Z",
};
export const exampleOrderAccess = { orderId: quoteId, status: "settling", accessToken: "<private token>" };
export const exampleQuote = {
  kind: "matched",
  capability: "ETH-USD market snapshot",
  format: "Text",
  supplierMinimum: "0.01",
  capabilityId: "market-snapshot",
  message: "Fixed testnet quote. The worker checks the supplier again before purchase.",
  network: paymentNetwork,
  quote: {
    id: quoteId, amount: "0.02", currency: paymentCurrency, network: paymentNetwork,
    expiresAt: "2026-12-05T12:01:40.000Z", deliveryDeadline: "2026-12-05T13:00:00.000Z",
    checkoutPath: "/api/checkout/" + quoteId,
  },
};
export const exampleDeliveredOrder = {
  id: quoteId, status: "delivered", capabilityId: "market-snapshot",
  result: { kind: "text", content: "ETH-USD market snapshot\nReported price: $1,500.00\nSupplier: Oracle7\nRetrieved: 2026-12-05T12:00:30.000Z\nPaid on Hedera testnet. Supplier data is informational." },
  marketSnapshot: { pair: "ETH/USD", priceUsd: "1500.00", source: "Oracle7", observedAt: null,
    aggregatedAt: null, retrievedAt: "2026-12-05T12:00:30.000Z" },
  transaction: buyerTransaction, supplierTransaction, amountPaid: "2000000",
};

export const publicTaskRouteUrl = "https://taskroute402.0xpay.fun";
export const previewInput = { task: "Get a current BTC/USD market snapshot", network: paymentNetwork };
export const previewCommand = `curl -sS --json '${JSON.stringify(previewInput)}' ${publicTaskRouteUrl}/api/quote`;
export const examplePreview = {
  kind: "matched", capabilityId: marketSnapshot.id, network: paymentNetwork,
  estimatedTotal: "0.015", message: "Price estimate only. Testnet checkout is unavailable here.",
};
export const exampleCapabilities = {
  ...capabilityResponse,
  capabilities: capabilityResponse.capabilities.map(entry => ({
    ...entry, availability: entry.requiresPayment ? "preview_only" : "free_lookup",
  })),
};

const post = (path: string, payload: object) =>
  `curl -si --json '${JSON.stringify(payload)}' "$TASKROUTE_URL${path}"`;
const sample = (status: string, value: object) => status + "\n" + JSON.stringify(value, null, 2);

export const apiExamples = {
  capabilities: {
    request: 'curl -si "$TASKROUTE_URL/api/capabilities"',
    response: sample("200 OK", exampleCapabilities),
    error: "If the site cannot be reached, check your TASKROUTE_URL before requesting a quote.",
  },
  quote: {
    request: post("/api/quote", quoteInput),
    response: sample("200 OK", exampleQuote),
    error: sample("200 OK", { kind: "budget", message: "The fixed price is above your budget. Increase it or change the request." }),
  },
  native: {
    request: 'curl -si --json "{\\"accountId\\":\\"$HEDERA_ACCOUNT_ID\\"}" "$TASKROUTE_URL/api/checkout/$QUOTE_ID"',
    response: "402 Payment Required\nPAYMENT-REQUIRED: <base64 x402 v2 challenge>\n\n" +
      JSON.stringify({ message: "A signed testnet payment is required." }, null, 2),
    retry: 'curl -si --json "{\\"accountId\\":\\"$HEDERA_ACCOUNT_ID\\"}" -H "PAYMENT-SIGNATURE: $PAYMENT_SIGNATURE" "$TASKROUTE_URL/api/checkout/$QUOTE_ID"',
    settled: sample("202 Accepted", exampleOrderAccess),
    error: sample("410 Gone", { message: "This quote expired. Find services again for a fresh price." }),
  },
  metamask: {
    request: post("/api/checkout/$QUOTE_ID/evm", evmPrepareInput),
    response: sample("200 OK", evmPreparation),
    retry: 'curl -si --json "{\\"hash\\":\\"$EVM_TX_HASH\\",\\"secret\\":\\"$EVM_PAYMENT_SECRET\\"}" "$TASKROUTE_URL/api/checkout/$QUOTE_ID/evm"',
    settled: sample("200 OK", { ...exampleOrderAccess, status: "paid" }),
    error: sample("425 Too Early", { message: "Hedera is indexing the payment." }),
  },
  order: {
    request: 'curl -si -H "Authorization: Bearer $ORDER_TOKEN" "$TASKROUTE_URL/api/orders/$ORDER_ID"',
    response: sample("200 OK", exampleDeliveredOrder),
    error: sample("404 Not Found", { message: "Order not found." }),
  },
  transaction: {
    request: 'curl -si "$TASKROUTE_URL/api/transactions/$TRANSACTION_ID"',
    response: "307 Temporary Redirect\nLocation: https://hashscan.io/testnet/transaction/1700000000.123456789",
    error: sample("404 Not Found", { message: "This transaction is not indexed yet. Check again shortly." }),
  },
} as const;
