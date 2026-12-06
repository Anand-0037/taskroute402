import { rhizoQuoteAttempts, rhizoQuoteTimeoutMs, supplierQuoteAttempts, supplierQuoteTimeoutMs } from "./worker-timing";

const retryable = new Set([408, 500, 502, 503, 504]);

async function readQuoteResponse(read: () => Promise<Response>, attempts: number) {
  for (let attempt = 1; attempt < attempts; attempt++) {
    const response = await read().catch(() => null);
    if (response && !retryable.has(response.status)) return response;
    await response?.body?.cancel().catch(() => {});
  }
  return read();
}

// These helpers only request unsigned terms. The payment path uses separate code.
export async function readQuoteMetadata(url: string, signal?: AbortSignal) {
  return readQuoteResponse(() => {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(supplierQuoteTimeoutMs);
    return fetch(url, {
      headers: { Accept: "application/json" },
      redirect: "error",
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }, supplierQuoteAttempts);
}

export function postUnsignedQuoteMetadata(url: string, body: string) {
  return readQuoteResponse(() => fetch(url, {
    method: "POST", body, headers: { Accept: "application/json", "Content-Type": "application/json" },
    signal: AbortSignal.timeout(rhizoQuoteTimeoutMs), redirect: "error", cache: "no-store",
  }), rhizoQuoteAttempts);
}
