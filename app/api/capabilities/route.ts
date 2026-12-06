import { capabilityResponse, needsRhizoWorker } from "@/lib/capabilities";
import { conditionalMarketId } from "@/lib/conditional-market";
import { scoutbookFeed } from "@/lib/scoutbook-task";
import { admitPublicRequest, admissionResponse } from "@/server/public-admission";
import { publicReadiness } from "@/server/public-readiness";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const admission = await admitPublicRequest("readiness", request);
  if (admission.kind !== "allowed") return admissionResponse(admission);
  const status = await publicReadiness();
  return Response.json({
    ...capabilityResponse,
    mixedComposition: { ...capabilityResponse.mixedComposition,
      availability: status?.mixedCheckoutAvailable?.testnet === true ? "checkout_ready" : "preview_only",
      scoutbookAvailability: status?.scoutbookCheckoutAvailable?.testnet === true ? "checkout_ready" : "preview_only" },
    paidComposition: { ...capabilityResponse.paidComposition,
      availability: status?.composedCheckoutAvailable?.testnet === true ? "checkout_ready" : "preview_only",
      scoutbookMarketAvailability: status?.scoutbookCheckoutAvailable?.testnet === true ? "checkout_ready" : "preview_only" },
    capabilities: capabilityResponse.capabilities.map((capability) => {
      const ready = capability.id === conditionalMarketId ? status?.conditionalCheckoutAvailable?.testnet === true
        : capability.id === scoutbookFeed.id ? status?.scoutbookCheckoutAvailable?.testnet === true
        : needsRhizoWorker(capability.id) ? status?.rhizoCheckoutAvailable?.testnet === true
        : status?.checkoutAvailable?.testnet === true;
      return {
        ...capability,
        // Worker readiness cannot promise that a supplier will return payable terms.
        availability: !capability.requiresPayment ? "free_lookup" : ready ? "quote_required" : "preview_only",
      };
    }),
  }, { headers: { "Cache-Control": "no-store" } });
}
