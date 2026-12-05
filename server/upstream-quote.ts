import { supplierQuoteAttempts, supplierQuoteTimeoutMs } from "./worker-timing";

const retryable = new Set([408, 500, 502, 503, 504]);

// This helper sends only unsigned GET requests. Settlement and supplier purchase never use it.
export async function readQuoteMetadata(url: string) {
  const read = () => fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(supplierQuoteTimeoutMs),
  });

  for (let attempt = 1; attempt < supplierQuoteAttempts; attempt++) {
    const response = await read().catch(() => null);
    if (response && !retryable.has(response.status)) return response;
    await response?.body?.cancel().catch(() => {});
  }
  return read();
}
