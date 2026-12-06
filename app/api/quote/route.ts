import { quoteRequest } from "@/server/quotes";
import { readBoundedJson } from "@/server/request-json";

export const runtime = "nodejs";

const maximumConcurrentRequests = 24;
let activeRequests = 0;

export async function POST(request: Request) {
  if (activeRequests >= maximumConcurrentRequests) {
    return Response.json({ kind: "unavailable", message: "Quote service is busy. Try again shortly. You have not been charged." },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "5" } });
  }
  activeRequests++;
  try {
    const parsed = await readBoundedJson(request);
    if (parsed.status === 400) return quoteRequest(null, true);
    if (parsed.status !== 200) return Response.json({ kind: "invalid", message: parsed.message },
      { status: parsed.status, headers: { "Cache-Control": "no-store" } });
    return await quoteRequest(parsed.value, true);
  } finally {
    activeRequests--;
  }
}
