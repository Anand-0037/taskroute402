import { capabilities } from "@/lib/capabilities";

export function GET() {
  return Response.json({
    network: "hedera:testnet",
    currency: "HBAR",
    quoteEndpoint: "/api/quote",
    capabilities,
  });
}
