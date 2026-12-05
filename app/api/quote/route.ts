import { quoteRequest } from "@/server/quotes";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const input: unknown = await request.json().catch(() => null);
  return quoteRequest(input, true);
}
