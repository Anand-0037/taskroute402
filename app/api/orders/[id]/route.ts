import { checkAccessToken, reconcileNativePayment, findOrder, buyerOrderView } from "@/server/orders";

export const runtime = "nodejs";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const options = { headers: { "Cache-Control": "no-store" } };
  if (!process.env.DATABASE_URL) return Response.json({ message: "Order service is not configured." }, { ...options, status: 503 });
  const order = await findOrder(id);
  if (!order || !checkAccessToken(order, request.headers.get("authorization"))) {
    return Response.json({ message: "Order not found." }, { ...options, status: 404 });
  }
  return Response.json(buyerOrderView(await reconcileNativePayment(order)), options);
}
