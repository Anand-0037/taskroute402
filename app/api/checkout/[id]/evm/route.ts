import { evmCheckout, evmPaymentTerms, evmUnavailable } from "@/server/evm-checkout";

import { checkoutUpstream, relayCheckout, relayUnavailable } from "@/server/checkout-upstream";

export const runtime = "nodejs";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (checkoutUpstream()) {
    return relayCheckout("/api/checkout/" + id + "/evm", request).catch(relayUnavailable);
  }
  if (!process.env.DATABASE_URL) return evmUnavailable();
  return evmPaymentTerms(id).catch(evmUnavailable);
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (checkoutUpstream()) {
    return relayCheckout("/api/checkout/" + id + "/evm", request).catch(relayUnavailable);
  }
  if (!process.env.DATABASE_URL) return evmUnavailable();
  try {
    return await evmCheckout(request, id);
  } catch {
    return evmUnavailable();
  }
}
