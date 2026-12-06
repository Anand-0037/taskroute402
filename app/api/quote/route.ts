import { quoteRequest } from "@/server/quotes";

export const runtime = "nodejs";

const maximumBodyBytes = 16_384;
const maximumConcurrentRequests = 24;
let activeRequests = 0;

export async function POST(request: Request) {
  if (activeRequests >= maximumConcurrentRequests) {
    return Response.json({ kind: "unavailable", message: "Quote service is busy. Try again shortly. You have not been charged." },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "5" } });
  }
  activeRequests++;
  try {
    const reader = request.body?.getReader();
    if (!reader) return quoteRequest(null, true);
    const decoder = new TextDecoder();
    let bytes = 0;
    let body = "";
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      void reader.cancel().catch(() => undefined);
    }, 5000);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maximumBodyBytes) {
          void reader.cancel().catch(() => undefined);
          return Response.json({ kind: "invalid", message: "Quote requests must be 16 KB or smaller." },
            { status: 413, headers: { "Cache-Control": "no-store" } });
        }
        body += decoder.decode(value, { stream: true });
      }
    } catch {
      return quoteRequest(null, true);
    } finally {
      clearTimeout(timeout);
      reader.releaseLock();
    }
    if (timedOut) return Response.json({ kind: "invalid", message: "Send the complete quote request and try again." },
      { status: 408, headers: { "Cache-Control": "no-store" } });
    let input: unknown;
    try {
      input = JSON.parse(body + decoder.decode());
    } catch {
      return quoteRequest(null, true);
    }
    return await quoteRequest(input, true);
  } finally {
    activeRequests--;
  }
}
