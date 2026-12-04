import { evmCheckout, evmUnavailable } from "@/server/evm-checkout";

export const runtime = "nodejs";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!process.env.DATABASE_URL) return evmUnavailable();
  try {
    return await evmCheckout(request, (await params).id);
  } catch {
    return evmUnavailable();
  }
}
