import { capabilityResponse } from "@/lib/capabilities";
import { capabilityAvailability, capabilityCheckoutBlockers } from "@/server/checkout-readiness";

export async function GET() {
  const blockers = await capabilityCheckoutBlockers();
  return Response.json({
    ...capabilityResponse,
    capabilities: capabilityResponse.capabilities.map((capability) => ({
      ...capability,
      availability: capabilityAvailability(capability, blockers),
    })),
  }, { headers: { "Cache-Control": "no-store" } });
}
