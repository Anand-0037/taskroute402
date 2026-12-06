function utcTimestamp(value: string | undefined) {
  return value && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) ? value : undefined;
}

export function parseMarketReceipt(text: string) {
  const [title, ...lines] = text.split(/\r?\n/);
  const pair = /^([A-Z0-9]+)-USD market snapshot$/.exec(title)?.[1];
  const field = (prefix: string) => lines.find(line => line.startsWith(prefix))?.slice(prefix.length).trim();
  const price = field("Reported price: ");
  if (!pair || !price || !/^\$\d[\d,]*(?:\.\d+)?$/.test(price)) return null;
  const retrieved = utcTimestamp(field("Retrieved: "));
  const observed = utcTimestamp(field("Observed: "));
  const aggregated = utcTimestamp(field("Aggregated: "));
  const threshold = field("Threshold check: ");
  const explanation = field("AI explanation (Rhizo): ");
  return {
    pair: pair + "/USD",
    ...(observed && { observed }),
    ...(aggregated && { aggregated }),
    ...(threshold && { threshold }),
    ...(explanation && { explanation }),
    price,
    source: field("Supplier: ") || undefined,
    retrieved,
  };
}


export function marketSnapshotData(text: string) {
  const market = parseMarketReceipt(text);
  if (!market) return undefined;
  return {
    pair: market.pair,
    priceUsd: market.price.slice(1).replaceAll(",", ""),
    source: market.source ?? null,
    observedAt: market.observed ?? null,
    aggregatedAt: market.aggregated ?? null,
    retrievedAt: market.retrieved ?? null,
    ...(market.threshold && { threshold: market.threshold }),
  };
}

export type MarketSnapshotData = NonNullable<ReturnType<typeof marketSnapshotData>>;
