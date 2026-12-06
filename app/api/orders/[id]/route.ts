import { checkAccessToken, reconcileNativePayment, findOrder, buyerOrderView } from "@/server/orders";
import { readBriefSteps } from "@/server/subcontracts";

import { checkoutUpstream, relayCheckout, relayUnavailable } from "@/server/checkout-upstream";

export const runtime = "nodejs";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (checkoutUpstream()) {
    return relayCheckout("/api/orders/" + id, request).catch(relayUnavailable);
  }
  const options = { headers: { "Cache-Control": "no-store" } };
  if (!process.env.DATABASE_URL) return Response.json({ message: "Order service is not configured." }, { ...options, status: 503 });
  const order = await findOrder(id);
  if (!order || !checkAccessToken(order, request.headers.get("authorization"))) {
    return Response.json({ message: "Order not found." }, { ...options, status: 404 });
  }
  const observed = await reconcileNativePayment(order);
  const base = buyerOrderView(observed);
  if (observed.subcontract_kind !== "market_brief" && observed.subcontract_kind !== "composed_work" &&
      observed.subcontract_kind !== "composed_scoutbook" && observed.subcontract_kind !== "composed_independent_scoutbook") return Response.json(base, options);
  const subcontractSteps = await readBriefSteps(observed.id);
  return Response.json({ ...base, subcontractSteps }, options);
}
