const videoOutput = /\b(?:videos?|clips?|reels?|mp4|ugc (?:ad|creative|content))\b/i;
const production = /^(?:(?:please\s+|(?:can|could|would) you\s+|i (?:want|need|would like) (?:you to\s+)?))*\b(?:generate|create|make|produce|render|shoot|order|i need|i want)\b/i;
const nonVideoOutput = /^\s*(?:(?:please\s+|(?:can|could|would) you\s+))*\b(?:make|create|generate|produce)\s+(?:(?:a|an|the)\s+)?(?:script|storyboard|captions?|plan|brief|thumbnail|image|audio|voiceover|list|comparison|budget|estimate)\b/i;

export const videoCheckoutUnavailable = "Video generation checkout is unavailable. TaskRoute needs an approved testnet supplier to sell this work here.";

export function requestsVideo(task: string) {
  const text = task.trim();
  return production.test(text) && videoOutput.test(text) && !nonVideoOutput.test(text);
}

export type VideoSupplierOffer = {
  provider: "x402video";
  network: "eip155:8453";
  asset: "USDC";
  amountAtomic: string;
  checkedAt: string;
  evidence: "live-challenge";
};
