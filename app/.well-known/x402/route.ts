import { capabilityResponse } from "@/lib/capabilities";
import { publicOrigin, siteName } from "@/lib/site";

// x402 discovery manifest. Checkout resources are created per quote, so crawlers are pointed to the
// OpenAPI document (which marks the paid operation with x-payment-info) and the quote flow.
export function GET() {
  const url = (path: string) => (publicOrigin ?? "") + path;
  return Response.json({
    version: 1,
    name: siteName,
    description: "Subcontracting agent: describe a task, get one fixed quote, pay once with x402 on Hedera, and receive the finished result.",
    resources: [],
    openapi: url("/openapi.json"),
    llms: url("/llms.txt"),
    quoteEndpoint: url(capabilityResponse.quoteEndpoint),
    capabilities: url("/api/capabilities"),
    catalog: url("/api/catalog"),
    networks: [capabilityResponse.network],
    instructions: "POST {task, maxPrice, deadline, network} to the quote endpoint. A matched quote returns quote.checkoutPath, an x402 v2 resource that answers 402 with exact Hedera payment terms. Pay that challenge, then poll /api/orders/{id} with the returned access token.",
  }, { headers: { "Cache-Control": "public, max-age=300" } });
}
