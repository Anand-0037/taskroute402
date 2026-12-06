import { isMarketPair } from "./worker-supplier";
export { marketBriefPair } from "../lib/market-brief";

export function marketBriefDeliverable(pair: string) {
  return pair.replace("-", "/") + " snapshot and a short AI explanation of how to read it";
}

export function marketBriefPrompt(pair: string, snapshot: string) {
  const price = /^Reported price: (\$[0-9,.]+)$/m.exec(snapshot)?.[1];
  if (!isMarketPair(pair) || !snapshot.startsWith(pair + " market snapshot\n") || !price) {
    throw Error("A validated market snapshot is required before writing the brief.");
  }
  const observed = /^Observed: (\d{4}-\d\d-\d\dT[0-9:.]+Z)$/m.test(snapshot);
  // Only checked structural facts leave TaskRoute. Supplier-defined source labels and buyer text never enter this prompt.
  return "Write one or two short sentences for a beginner explaining how to read a " +
    pair.replace("-", "/") + " spot price (" + price + "). " +
    (observed ? "A source observation time was supplied." : "The source observation time was unavailable.") +
    " Explain that this is a single snapshot. Do not repeat numeric figures, forecast prices, or give investment advice. Return plain text.";
}

export function validateMarketBriefNote(note: string) {
  const text = note.trim();
  if (text.length < 30 || text.length > 650 || /[\r\n<>$0-9]|https?:|%|\b(?:buy|sell|invest)\b/i.test(text)) {
    throw Error("Rhizo did not return an eligible short explanation.");
  }
  return text;
}

