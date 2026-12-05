export function parseMarketReceipt(text: string) {
  const [title, ...lines] = text.split(/\r?\n/);
  const pair = /^([A-Z0-9]+)-USD market snapshot$/.exec(title)?.[1];
  const field = (prefix: string) => lines.find(line => line.startsWith(prefix))?.slice(prefix.length).trim();
  const price = field("Reported price: ");
  if (!pair || !price || !/^\$\d[\d,]*(?:\.\d+)?$/.test(price)) return null;
  const retrieved = field("Retrieved: ");
  const observed = field("Observed: ");
  const aggregated = field("Aggregated: ");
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
    retrieved: retrieved && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(retrieved) &&
      Number.isFinite(Date.parse(retrieved)) ? retrieved : undefined,
  };
}
