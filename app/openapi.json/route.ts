import { capabilityNetworks, capabilityResponse, paymentCurrency, paymentNetwork } from "@/lib/capabilities";
import { evmPreparation, exampleDeliveredOrder, exampleOrderAccess, exampleQuote, nativeInput, quoteInput } from "@/lib/api-examples";
import { publicOrigin } from "@/lib/site";

const string = { type: "string" };
const commitSha = { type: ["string", "null"], pattern: "^[a-f0-9]{40}$" };
const timestamp = { ...string, format: "date-time" };
const nullableTimestamp = { type: ["string", "null"], format: "date-time" };
const decimal = { ...string, pattern: "^\\d{1,6}(\\.\\d{1,8})?$" };
const tinybars = { ...string, pattern: "^\\d+$", description: "Decimal tinybars. 100,000,000 tinybars equal 1 HBAR." };
const accountId = { ...string, pattern: "^0\\.0\\.[1-9]\\d*$" };
const network = { ...string, const: paymentNetwork };
const currency = { ...string, const: paymentCurrency };
const status = {
  ...string,
  enum: ["quoted", "settling", "paid", "fulfilling", "delivered", "needs_review", "refund_pending", "refunded"],
};

type Schema = object;
const object = (properties: Record<string, Schema>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required });
const json = (schema: Schema, example?: object) => ({ "application/json": { schema, example } });
const body = (schema: Schema, example?: object) => ({ required: true, content: json(schema, example) });
const message = object({ message: string });
const nativePaymentError = object({ message: string, paymentState: { ...string, const: "not-submitted",
  description: "Definitive pre-submission rejection. Save this attempt for records and start a fresh quote." } }, ["message"]);
const reply = (description: string, schema: Schema = message, example?: object) => ({ description, content: json(schema, example) });
const header = (description: string, required = false) => ({ description, required, schema: string });
const id = (description: string, schema: Schema = { ...string, format: "uuid" }) =>
  [{ name: "id", in: "path", required: true, description, schema }];

const quote = object({
  id: { ...string, format: "uuid" }, amount: decimal, currency, network, expiresAt: timestamp,
  deliveryDeadline: timestamp, checkoutPath: string,
});
const discoverySources = { type: "array", items: object({
  name: string, url: string, evidence: { ...string, enum: ["directory", "operator-manifest", "live-challenge"] },
  status: { ...string, enum: ["ok", "partial", "unavailable"] }, offers: { type: "integer", minimum: 0 },
}) };
const discoveryListings = { type: "array", items: object({
  endpoint: string, method: string, network: string, asset: string, amountAtomic: string, description: string,
  scheme: string, payTo: string, operator: string, mimeType: string, reportedAt: timestamp, checkedAt: timestamp, priceSource: string,
  sponsoredTransfer: { type: "boolean" }, maxTimeoutSeconds: { type: "integer" },
  order: { oneOf: [
    object({ capability: { const: "market-snapshot" }, pair: string }),
    object({ capability: { const: "rhizo-chat" } }),
  ] },
  requestExample: object({ method: { ...string, enum: ["GET", "POST"] }, body: string }, ["method"]),
  priceEvidence: { ...string, enum: ["directory", "operator-manifest", "live-challenge"] },
  sources: { type: "array", items: object({ name: string, url: string, evidence: string }) },
}, ["endpoint", "method", "network", "asset", "amountAtomic", "description", "priceEvidence", "sources"]) };
const coverage = { sources: discoverySources, partial: { type: "boolean" }, observedAt: timestamp };
const freshnessNote = { ...string, description: "Pre-payment limits on verifying the age of the market price." };
const usdReading = { ...string, pattern: "^[0-9]{1,12}([.][0-9]{1,8})?$" };
const conditionalPolicy = object({ direction: { ...string, enum: ["above", "below"] }, thresholdUsd: usdReading });
const quoteTerms = {
  conditionalPolicy,
  capability: string, capabilityId: string,
  format: string, supplierMinimum: decimal, estimatedTotal: decimal, network, buyerCap: decimal, supplier: string,
  supplierPrice: string, inputSharing: string, supplierPricingNote: string, freshnessNote,
  work: object({ deliverable: string, steps: { type: "array", items: string } }),
  procurement: object({
    strategy: string, selected: { type: ["string", "null"] },
    candidates: { type: "array", items: object({ provider: string, status: string,
      costTinybars: tinybars, amount: tinybars, asset: string }, ["provider", "status"]) },
  }),
  estimate: object({ operatingCost: decimal, operatingCostConfigured: { type: "boolean" }, refundLoss: decimal, contribution: decimal }),
};
const quoteProblem = (kind: "budget" | "unavailable" | "invalid" | "clarify") =>
  object({ kind: { ...string, const: kind }, message: string,
    alternatives: { type: "array", items: object({ label: string, task: string }) },
    ...quoteTerms }, ["kind", "message"]);
const orderAccess = object({ orderId: { ...string, format: "uuid" }, status, accessToken: string });
const conditionalReading = object({ priceUsd: usdReading, observedAt: nullableTimestamp, retrievedAt: timestamp, source: string });
const conditionalReceipt = object({
  policy: conditionalPolicy,
  branch: { ...string, enum: ["skip", "purchase"] }, primary: conditionalReading, confirmation: conditionalReading,
  outcome: { ...string, enum: ["no-trigger", "both-reported-trigger", "hold-for-review"] },
  spendStatus: { ...string, enum: ["skipped", "purchased", "pending", "under-review", "not-purchased"] },
  maximumSupplierTinybars: tinybars,
  actualSupplierTinybars: { ...tinybars, type: ["string", "null"] },
  unusedSupplierTinybars: { ...tinybars, type: ["string", "null"] },
  sellerFeesTinybars: { ...tinybars, type: ["string", "null"] },
  contributionBeforeOperatingCostsTinybars: { type: ["string", "null"], pattern: "^-?[0-9]+$" },
}, ["policy", "branch", "primary", "spendStatus", "maximumSupplierTinybars", "actualSupplierTinybars",
  "unusedSupplierTinybars", "sellerFeesTinybars", "contributionBeforeOperatingCostsTinybars"]);
const order = object({
  conditionalReceipt,
  id: { ...string, format: "uuid" }, status, capabilityId: string, result: object({ kind: { ...string, enum: ["text", "svg", "image"] }, content: string }), failure: string, transaction: string,
  marketSnapshot: object({
    pair: string,
    priceUsd: { ...string, pattern: "^\\d+(\\.\\d+)?$", description: "Supplier-reported price from the delivered result, as a decimal USD string." },
    source: { type: ["string", "null"] },
    observedAt: nullableTimestamp, aggregatedAt: nullableTimestamp, retrievedAt: nullableTimestamp,
    threshold: string,
  }, ["pair", "priceUsd", "source", "observedAt", "aggregatedAt", "retrievedAt"]),
  supplierTransaction: string, refundTransaction: string, amountPaid: tinybars, amountRefunded: tinybars,
  subcontractSteps: { type: "array", items: object({
    position: { type: "integer", enum: [1, 2] }, budget: tinybars, status: string,
    amount: { type: ["string", "null"] }, transaction: { type: ["string", "null"] },
  }) },
}, ["id", "status"]);

const spec = {
  openapi: "3.1.0",
  info: {
    title: "TaskRoute 402 API",
    version: "1.0.0",
    description: "Quote, purchase and retrieve market snapshots and conditional BTC/USD threshold checks on Hedera testnet. Buyer payments use test HBAR.",
  },
  servers: [{ url: publicOrigin ?? "/" }],
  externalDocs: { url: (publicOrigin ?? "") + "/docs", description: "TaskRoute integration guide" },
  paths: {
    "/api/capabilities": {
      get: {
        operationId: "listCapabilities",
        summary: "List available work and payment network",
        responses: {
          "200": {
            description: "Public capability list",
            content: {
              "application/json": {
                schema: object({ network, currency, networks: { type: "array", items: { ...string, enum: capabilityNetworks } }, quoteEndpoint: string, discoveryEndpoint: string, capabilities: {
                  type: "array", items: object({ id: string, label: string, description: string, format: string, page: string, exampleTask: string, pairs: { type: "array", items: string }, requiresPayment: { type: "boolean" },
                    availability: { ...string, enum: ["checkout_ready", "preview_only", "free_lookup"] },
                    networks: { type: "array", items: { ...string, enum: capabilityNetworks } } }, ["id", "label", "description", "format", "page", "exampleTask", "requiresPayment", "availability", "networks"]),
                } }),
                example: { ...capabilityResponse, capabilities: capabilityResponse.capabilities.map((entry) => ({
                  ...entry, availability: entry.requiresPayment ? "preview_only" : "free_lookup",
                })) },
              },
            },
          },
        },
      },
    },
    "/api/readiness": {
      get: {
        operationId: "getReadiness",
        summary: "Check configuration, worker presence, seller reserve and catalog freshness",
        responses: { "200": reply("This check does not reserve funds or prepare a quote.", object({
          version: commitSha,
          release: object({ webSha: commitSha, checkoutSha: commitSha, requiredWorkerProtocol: { type: "integer" },
            checkoutWorkerProtocol: { type: ["integer", "null"] },
            workerProtocols: { type: "array", items: { type: "integer" } },
            acceptingWorkerShas: { type: "array", items: commitSha } }),
          dependencies: object({
            database: { enum: ["unconfigured", "reachable", "unreachable"] },
            catalogStorage: { enum: ["not_checked", "readable", "unavailable"] },
            worker: { enum: ["not_checked", "unverified", "ready", "stalled", "incompatible", "stale", "missing"] },
            sellerReserve: { enum: ["not_checked", "sufficient", "insufficient", "unverified"] },
            facilitator: { enum: ["not_checked", "ready", "unavailable", "invalid_fee_payer"] },
          }),
          workerHeartbeatAt: object({ testnet: { type: ["string", "null"], format: "date-time" },
            mainnet: { type: "null" } }),
          databaseReady: { type: "boolean" },
          catalogFresh: object({ testnet: { type: "boolean" }, mainnet: { type: "boolean" } }),
          catalogAvailability: object({
            testnet: { ...string, enum: ["observed", "unknown"] }, mainnet: { ...string, enum: ["observed", "unknown"] },
          }),
          workerLive: object({ testnet: { type: "boolean" }, mainnet: { type: "boolean", const: false } }),
          workerQueueProgressAt: object({
            testnet: { type: ["string", "null"], format: "date-time" }, mainnet: { type: "null" },
          }),
          workerReady: object({ testnet: { type: "boolean" }, mainnet: { type: "boolean", const: false } }),
          conditionalCheckoutAvailable: object({ testnet: { type: "boolean" }, mainnet: { type: "boolean", const: false } }),
          checkoutAvailable: object({ testnet: { type: "boolean" }, mainnet: { type: "boolean", const: false } }),
          rhizoCheckoutAvailable: object({ testnet: { type: "boolean" }, mainnet: { type: "boolean", const: false } }),
          testnetCheckoutBlocker: { enum: ["configuration", "worker", "reserve", "reserve_unverified", "facilitator", null] },
        }, ["version", "release", "databaseReady", "catalogFresh", "catalogAvailability", "workerLive",
          "workerQueueProgressAt", "workerReady", "checkoutAvailable", "rhizoCheckoutAvailable", "testnetCheckoutBlocker"])) },
      },
    },
    "/api/discovery": {
      post: {
        operationId: "discoverSuppliers",
        summary: "Search Hedera x402 offers and optional unverified public web leads",
        requestBody: body(object({
          query: { ...string, minLength: 2, maxLength: 240 },
          network: { ...string, enum: capabilityNetworks },
          includeWeb: { type: "boolean", default: false },
        }, ["query", "network"]), { query: "Find an API for chat completions", network: paymentNetwork, includeWeb: false }),
        responses: {
          "200": reply("Indexed offers, source coverage, and optional public search leads", object({
            network: { ...string, enum: capabilityNetworks }, query: string,
            terms: { type: "array", items: string }, interpreted: { type: "boolean" },
            domain: string, paymentRequired: { const: false },
            catalog: object({
              available: { type: "boolean" }, partial: { type: "boolean" },
              observedAt: nullableTimestamp, sources: { type: "array", items: { type: "object" } },
              offers: { type: "integer" }, listings: { type: "array", items: { type: "object" } },
              csv: string, exportedOffers: { type: "integer" },
            }, ["available", "partial", "observedAt", "sources", "offers", "listings", "exportedOffers"]),
            web: object({
              state: { ...string, enum: ["not_requested", "unconfigured", "available", "unavailable"] },
              provider: { ...string, enum: ["github", "firecrawl"] },
              leads: { type: "array", items: object({ url: string, title: string, description: string }) },
            }, ["state", "leads"]),
          }, ["network", "query", "terms", "interpreted", "paymentRequired", "catalog", "web"])),
          "400": reply("Invalid network or public research query"),
          "408": reply("Discovery request body did not arrive in time"),
          "413": reply("Discovery request body exceeded its size limit"),
          "503": { description: "No requested source is currently available. The body includes source status." },
        },
      },
    },
    "/api/catalog": {
      get: {
        operationId: "searchCatalog",
        summary: "Search advertised x402 endpoints on the selected Hedera network",
        parameters: [
          { in: "query", name: "network", schema: { ...string, enum: capabilityNetworks, default: paymentNetwork } },
          { in: "query", name: "q", schema: { ...string, maxLength: 120 } },
          { in: "query", name: "format", schema: { ...string, enum: ["json", "csv"], default: "json" } },
        ],
        responses: {
          "200": { description: "Matching listings on the selected network. CSV downloads preserve the current filters.", content: {
            ...json(object({ network: string, query: string, ...coverage, paymentRequired: { type: "boolean", const: false },
              listings: discoveryListings })),
            "text/csv": { schema: string },
          } },
          "400": reply("Invalid filters", object({ message: string })),
          "503": reply("Catalog unavailable", object({ message: string })),
        },
      },
    },
    "/api/quote": {
      post: {
        operationId: "requestQuote",
        summary: "Describe a task to get a clarification, a free lookup, or a price for supported work",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: object({
                task: { ...string, minLength: 2, maxLength: 1500 },
                network: { ...string, enum: capabilityNetworks, default: paymentNetwork },
                maxPrice: { ...decimal, description: "Positive decimal budget in HBAR. Omit it for a non-payable estimate or free lookup." },
                deadline: { ...string, enum: ["asap", "hour", "today", "tomorrow"], description: "Required for payable quotes. 15 minutes, 1 hour, 8 hours or 24 hours." },
              }, ["task"]),
              example: quoteInput,
            },
          },
        },
        responses: {
          "200": reply("Check kind. A matched response is purchasable only when it includes quote.", { oneOf: [
            object({
              kind: { ...string, const: "matched" }, message: string,
              ...quoteTerms, quote,
            }, ["kind", "message", "capability", "capabilityId", "format", "supplierMinimum", "network"]),
            object({ kind: { ...string, const: "catalog" }, message: string, csv: string,
              offers: { type: "integer", minimum: 0 }, network: { ...string, enum: capabilityNetworks }, ...coverage }),
            object({ kind: { ...string, const: "catalog-search" }, message: string, query: string,
              offers: { type: "integer", minimum: 0 }, network: { ...string, enum: capabilityNetworks },
              listings: discoveryListings, ...coverage }),
            object({ kind: { ...string, const: "exchange-rate" }, message: string,
              network: { ...string, enum: capabilityNetworks }, usdPerHbar: decimal, expiresAt: { ...string, format: "date-time" },
              source: { ...string, format: "uri" } }),
            quoteProblem("clarify"),
            quoteProblem("budget"),
            quoteProblem("unavailable"),
          ] }, exampleQuote),
          "400": reply("Invalid input", quoteProblem("invalid")),
          "408": reply("Quote request body did not arrive in time", quoteProblem("invalid")),
          "413": reply("Quote request body exceeded its size limit", quoteProblem("invalid")),
          "429": { ...reply("Quote capacity temporarily reached", quoteProblem("unavailable")), headers: { "Retry-After": header("Wait time in seconds.") } },
          "503": reply("Could not prepare a live quote", quoteProblem("unavailable")),
        },
      },
    },
    "/api/checkout/{id}": {
      parameters: id("Quote ID"),
      post: {
        operationId: "checkoutNative",
        summary: "Get or satisfy a native Hedera x402 challenge",
        description: "Use the exact challenge terms. Bind the transfer memo to taskroute:<quote ID>. Resume with the same signed payload after an interrupted response.",
        parameters: [{
          in: "header", name: "PAYMENT-SIGNATURE",
          ...header("Base64 JSON x402 v2 PaymentPayload. Omit on the first call to request a challenge."),
        }],
        requestBody: body(object({ accountId }), nativeInput),
        responses: {
          "200": {
            ...reply("Order and private access token", orderAccess),
            headers: { "PAYMENT-RESPONSE": header("Base64 JSON settlement response when returned by a fresh settlement.") },
          },
          "202": reply("Settlement pending. Poll the order with the returned token.", orderAccess, exampleOrderAccess),
          "400": reply("Invalid account or payment mismatch", nativePaymentError),
          "408": reply("Checkout request body did not arrive in time"),
          "402": {
            ...reply("A signed payment is required"),
            headers: { "PAYMENT-REQUIRED": header("Base64 JSON x402 v2 challenge. Read its resource and exact native HBAR requirements.", true) },
          },
          "404": reply("Quote not found"),
          "409": reply("An existing payment attempt conflicts, or a challenge was requested after payment began", nativePaymentError),
          "410": reply("Unpaid quote or unsubmitted signed payment expired", nativePaymentError),
          "413": reply("Checkout request body exceeded its size limit"),
          "422": reply("Facilitator rejected the payment", nativePaymentError),
          "503": reply("Checkout, verification, or order access unavailable"),
        },
      },
    },
    "/api/checkout/{id}/evm": {
      parameters: id("Quote ID"),
      get: {
        operationId: "previewMetaMaskPayment",
        summary: "Read the testnet recipient and value to estimate the fee before preparation",
        responses: {
          "200": reply("Payment terms without a treasury reservation", object({
            to: { ...string, pattern: "^0x[0-9a-fA-F]{40}$" },
            value: { ...string, pattern: "^0x[0-9a-f]+$", description: "Transaction value in wei, encoded as hex." },
          })),
          "404": reply("Quote not found"),
          "410": reply("Quote is no longer payable"),
          "503": reply("Fulfillment or payment terms unavailable"),
        },
      },
      post: {
        operationId: "checkoutMetaMask",
        summary: "Prepare or confirm a Hedera testnet EVM payment",
        description: "Use chain ID 296. See the guide for transaction data and how to resume with the same hash and secret.",
        requestBody: body({ oneOf: [
          object({
            prepare: { type: "boolean", const: true },
            from: { ...string, pattern: "^0x[0-9a-fA-F]{40}$" },
            proof: { ...string, pattern: "^[a-f0-9]{64}$", description: "Lowercase SHA-256 hex digest of the UTF-8 secret." },
            signature: { ...string, pattern: "^0x[0-9a-fA-F]{130}$", description: "Wallet signature of the TaskRoute preparation message." },
          }),
          object({
            hash: { ...string, pattern: "^0x[0-9a-fA-F]{64}$" },
            secret: { ...string, pattern: "^[a-f0-9]{64}$", description: "Private random secret. Never disclose it publicly." },
          }),
        ] }),
        responses: {
          "200": reply("Preparation terms or order access", { oneOf: [
            object({ to: { ...string, pattern: "^0x[0-9a-fA-F]{40}$" }, value: {
              ...string, pattern: "^0x[0-9a-f]+$", description: "Transaction value in wei, encoded as hex.",
            }, expiresAt: { ...string, format: "date-time", description: "Expiry of the preparation lease." } }),
            { ...orderAccess, properties: { ...orderAccess.properties, accessToken: { type: ["string", "null"] } } },
          ] }, evmPreparation),
          "400": reply("Malformed proof"),
          "408": reply("Checkout request body did not arrive in time"),
          "413": reply("Checkout request body exceeded its size limit"),
          "404": reply("Quote not found"),
          "409": reply("Reservation unavailable, conflicting payment, or an additional payment recorded for review"),
          "410": reply("Quote is no longer payable during preparation"),
          "422": reply("On-chain transfer did not match the expected payment"),
          "425": reply("Mirror Node is indexing. Retry with the same hash and secret."),
          "503": reply("Verification unavailable"),
        },
      },
    },
    "/api/orders/{id}": {
      parameters: id("Order ID returned by checkout"),
      get: {
        operationId: "getOrder",
        summary: "Read a private order, result or refund",
        security: [{ OrderToken: [] }],
        responses: {
          "200": reply("Current order state and available payment references", order, exampleDeliveredOrder),
          "404": reply("Order not found or invalid access token"),
          "503": reply("Order service unavailable"),
        },
      },
    },
    "/api/transactions/{id}": {
      parameters: id("URL-encoded Hedera transaction ID from the order", string),
      get: {
        operationId: "getTransactionLink",
        summary: "Open a successful Hedera testnet transaction on HashScan",
        responses: {
          "307": { description: "Redirect to the HashScan record", headers: { Location: header("HashScan testnet URL.", true) } },
          "400": reply("Invalid transaction ID"),
          "404": reply("No indexed successful transaction found"),
          "503": reply("Explorer lookup unavailable"),
        },
      },
    },
  },
  components: { securitySchemes: { OrderToken: {
    type: "http", scheme: "bearer", description: "Use the private accessToken returned by checkout.",
  } } },
};

export function GET() {
  return Response.json(spec);
}
