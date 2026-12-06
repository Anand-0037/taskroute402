import { capabilities, capabilityResponse } from "@/lib/capabilities";
import { homeDescription, publicOrigin, siteName } from "@/lib/site";

export function GET() {
  const url = (path: string) => (publicOrigin ?? "") + path;
  return new Response([
    "# " + siteName,
    "",
    "> " + homeDescription,
    "",
    "## Start here",
    "",
    `- [Browse capabilities](${url("/capabilities")}): Supported requests, outputs, and networks.`,
    ...capabilities.map(({ label, page, description, exampleTask }) =>
      `- [${label}](${url(page)}): ${description} Example task: ${exampleTask}.`),
    `- [Endpoint guide](${url("/docs")}): Copyable requests, example responses and errors, plus recovery steps.`,
    `- [OpenAPI](${url("/openapi.json")}): Request and response schemas for all commerce routes.`,
    `- [Discover suppliers for a task](${url("/capabilities/x402-directory")}): POST query, network and optional includeWeb to /api/discovery. Indexed offers carry payment-term evidence. Public web leads are separate and unverified.`,
    `- [Search the Hedera x402 catalog](${url("/api/catalog")}): Free listings from public catalogs, operator manifests, and unsigned supplier challenges. Set network to hedera:testnet or hedera:mainnet and use q for optional keywords.`,
    `- [Capabilities API](${url("/api/capabilities")}): Approved capabilities and the active quote endpoint.`,
    "",
    `- [Runnable agent client](${url("/docs#agent-client")}): Discover, quote, pay with an explicit cap, or reopen an existing order.`,
    "",
    "## Order lifecycle",
    "",
    `1. POST a task, maximum price and deadline to ${capabilityResponse.quoteEndpoint}. An orderable response has kind=matched and includes quote.checkoutPath. Quotes are free to request and expire. Payment uses ${capabilityResponse.currency} on ${capabilityResponse.network}.`,
    "2. POST the buyer account to checkoutPath to receive the native x402 challenge. Sign the exact terms only after approval. If payment is interrupted, reuse the same signed payload. For the MetaMask path, reuse the same transaction hash and secret.",
    "3. Poll GET /api/orders/{id} with the private bearer token returned by checkout. The order reports settlement, delivery, review, or refund state and includes available transaction references. Polling does not create a charge.",
    "",
  ].join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
