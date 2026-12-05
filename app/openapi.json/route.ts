import { capabilityNetworks, capabilityResponse, paymentCurrency, paymentNetwork } from "@/lib/capabilities";
import { evmPreparation, exampleDeliveredOrder, exampleOrderAccess, exampleQuote, nativeInput, quoteInput } from "@/lib/api-examples";
import { publicOrigin } from "@/lib/site";

const string = { type: "string" };
const timestamp = { ...string, format: "date-time" };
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
  scheme: string, payTo: string, operator: string, mimeType: string, reportedAt: timestamp,
  priceEvidence: { ...string, enum: ["directory", "operator-manifest", "live-challenge"] },
  sources: { type: "array", items: object({ name: string, url: string, evidence: string }) },
}, ["endpoint", "method", "network", "asset", "amountAtomic", "description", "priceEvidence", "sources"]) };
const coverage = { sources: discoverySources, partial: { type: "boolean" }, observedAt: timestamp };
const quoteProblem = (kind: "budget" | "unavailable" | "invalid") =>
  object({ kind: { ...string, const: kind }, message: string });
const orderAccess = object({ orderId: { ...string, format: "uuid" }, status, accessToken: string });
const order = object({
  id: { ...string, format: "uuid" }, status, result: object({ kind: { ...string, enum: ["text", "svg", "image"] }, content: string }), failure: string, transaction: string,
  supplierTransaction: string, refundTransaction: string, amountPaid: tinybars, amountRefunded: tinybars,
}, ["id", "status"]);

const spec = {
  openapi: "3.1.0",
  info: {
    title: "TaskRoute 402 API",
    version: "1.0.0",
    description: "Quote, purchase and retrieve market price snapshots and one-time USD threshold checks on Hedera testnet. All payments use test HBAR.",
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
                schema: object({ network, currency, networks: { type: "array", items: { ...string, enum: capabilityNetworks } }, quoteEndpoint: string, capabilities: {
                  type: "array", items: object({ id: string, label: string, description: string, format: string, page: string, exampleTask: string, pairs: { type: "array", items: string }, requiresPayment: { type: "boolean" }, networks: { type: "array", items: { ...string, enum: capabilityNetworks } } }, ["id", "label", "description", "format", "page", "exampleTask", "requiresPayment", "networks"]),
                } }),
                example: capabilityResponse,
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
          version: { type: ["string", "null"] },
          databaseReady: { type: "boolean" },
          catalogFresh: object({ testnet: { type: "boolean" }, mainnet: { type: "boolean" } }),
          workerReady: object({ testnet: { type: "boolean" }, mainnet: { type: "boolean", const: false } }),
          checkoutAvailable: object({ testnet: { type: "boolean" }, mainnet: { type: "boolean", const: false } }),
          testnetCheckoutBlocker: { enum: ["configuration", "worker", "reserve", "reserve_unverified", null] },
        })) },
      },
    },
    "/api/catalog": {
      get: {
        operationId: "searchCatalog",
        summary: "Search advertised x402 endpoints on the selected Hedera network",
        parameters: [
          { in: "query", name: "network", schema: { ...string, enum: capabilityNetworks, default: paymentNetwork } },
          { in: "query", name: "q", schema: { ...string, maxLength: 120 } },
        ],
        responses: {
          "200": reply("Free search across connected x402 sources. Price evidence describes the strongest observed claim.", object({
            network: string, query: string, ...coverage, paymentRequired: { type: "boolean", const: false },
            listings: discoveryListings,
          })),
          "400": reply("Invalid filters", object({ message: string })),
          "503": reply("Catalog unavailable", object({ message: string })),
        },
      },
    },
    "/api/quote": {
      post: {
        operationId: "requestQuote",
        summary: "Request a market snapshot quote, a catalog export, or a network exchange rate",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: object({
                task: { ...string, minLength: 8, maxLength: 1500 },
                network: { ...string, enum: capabilityNetworks, default: paymentNetwork },
                maxPrice: { ...decimal, description: "Positive decimal budget in HBAR, required for market snapshots." },
                deadline: { ...string, enum: ["asap", "hour", "today", "tomorrow"], description: "Required for market snapshots. 15 minutes, 1 hour, 8 hours or 24 hours." },
              }, ["task"]),
              example: quoteInput,
            },
          },
        },
        responses: {
          "200": reply("Check kind. A matched response is purchasable only when it includes quote.", { oneOf: [
            object({
              kind: { ...string, const: "matched" }, message: string, capability: string,
              format: string, supplierMinimum: decimal, network, quote, inputSharing: string,
              work: object({ deliverable: string, steps: { type: "array", items: string } }),
              procurement: object({
                strategy: string, selected: { type: ["string", "null"] },
                candidates: { type: "array", items: object({ provider: string, status: string,
                  costTinybars: tinybars, amount: tinybars, asset: string }, ["provider", "status"]) },
              }),
              estimate: object({ operatingCost: decimal, operatingCostConfigured: { type: "boolean" }, refundLoss: decimal, contribution: decimal }),
            }, ["kind", "message", "capability", "format", "supplierMinimum", "network"]),
            object({ kind: { ...string, const: "catalog" }, message: string, csv: string,
              offers: { type: "integer", minimum: 0 }, network: { ...string, enum: capabilityNetworks }, ...coverage }),
            object({ kind: { ...string, const: "catalog-search" }, message: string, query: string,
              offers: { type: "integer", minimum: 0 }, network: { ...string, enum: capabilityNetworks },
              listings: discoveryListings, ...coverage }),
            object({ kind: { ...string, const: "exchange-rate" }, message: string,
              network: { ...string, enum: capabilityNetworks }, usdPerHbar: decimal, expiresAt: { ...string, format: "date-time" },
              source: { ...string, format: "uri" } }),
            quoteProblem("budget"),
            quoteProblem("unavailable"),
          ] }, exampleQuote),
          "400": reply("Invalid input", quoteProblem("invalid")),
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
          "400": reply("Invalid account or payment mismatch"),
          "402": {
            ...reply("A signed payment is required"),
            headers: { "PAYMENT-REQUIRED": header("Base64 JSON x402 v2 challenge. Read its resource and exact native HBAR requirements.", true) },
          },
          "404": reply("Quote not found"),
          "409": reply("An existing payment attempt conflicts, or a challenge was requested after payment began"),
          "410": reply("Unpaid quote expired"),
          "422": reply("Facilitator rejected the payment"),
          "503": reply("Checkout, verification, or order access unavailable"),
        },
      },
    },
    "/api/checkout/{id}/evm": {
      parameters: id("Quote ID"),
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
