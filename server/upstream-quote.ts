const retryable = new Set([408, 500, 502, 503, 504]);

// This helper sends only unsigned GET requests. Settlement and supplier purchase never use it.
export async function readQuoteMetadata(url: string) {
  const read = () => fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(3500),
  });

  const first = await read().catch(() => null);
  if (first && !retryable.has(first.status)) return first;
  await first?.body?.cancel().catch(() => {});
  return read();
}
