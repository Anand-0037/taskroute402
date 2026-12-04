import { checkAccessToken, confirmPayment, findOrder, buyerOrderView } from "@/server/orders";
import { mirrorPayment } from "@/server/hedera-payments";

export const runtime = "nodejs";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const options = { headers: { "Cache-Control": "no-store" } };
  if (!process.env.DATABASE_URL) return Response.json({ message: "Order service is not configured." }, { ...options, status: 503 });
  let order = await findOrder(id);
  if (!order || !checkAccessToken(order, request.headers.get("authorization"))) {
    return Response.json({ message: "Order not found." }, { ...options, status: 404 });
  }
  if (order.status === "settling" && order.payment_tx && await mirrorPayment(order)) {
    order = await confirmPayment(id, order.payment_tx) ?? order;
  }
  return Response.json(buyerOrderView(order), options);
}
