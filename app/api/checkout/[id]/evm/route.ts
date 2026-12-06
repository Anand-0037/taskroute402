import { evmCheckout, evmCheckoutPaused, evmPaymentTerms, evmUnavailable } from "@/server/evm-checkout";
import { publicCheckoutBlocker } from "@/server/checkout-readiness";
import { readBoundedBody } from "@/server/request-json";

import { checkoutUpstream, relayCheckout, relayUnavailable } from "@/server/checkout-upstream";

export const runtime = "nodejs";

function errorResponse(message: string, status: number) {
  return Response.json({ message }, { status, headers: { "Cache-Control": "no-store" } });
}

function fulfillmentUnavailable() {
  return errorResponse("Fulfillment is offline. No payment was requested.", 503);
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (checkoutUpstream()) {
    const blocker = await publicCheckoutBlocker();
    if (blocker) return blocker === "paused" ? evmCheckoutPaused() : fulfillmentUnavailable();
    return relayCheckout("/api/checkout/" + id + "/evm", request).catch(relayUnavailable);
  }
  if (!process.env.DATABASE_URL) return evmUnavailable();
  return evmPaymentTerms(id).catch(evmUnavailable);
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (checkoutUpstream()) {
    const body = await readBoundedBody(request);
    if (body.status !== 200) return errorResponse(body.message, body.status);
    let action: unknown;
    try {
      action = JSON.parse(body.value);
    } catch {
      return errorResponse("Send a valid JSON object.", 400);
    }
    if (action === null || typeof action !== "object" || Array.isArray(action)) {
      return errorResponse("Send a valid JSON object.", 400);
    }
    if ("prepare" in action && action.prepare === true) {
      const blocker = await publicCheckoutBlocker();
      if (blocker) return blocker === "paused" ? evmCheckoutPaused() : fulfillmentUnavailable();
    }
    return relayCheckout("/api/checkout/" + id + "/evm", request, body.value).catch(relayUnavailable);
  }
  if (!process.env.DATABASE_URL) return evmUnavailable();
  try {
    return await evmCheckout(request, id);
  } catch {
    return evmUnavailable();
  }
}
