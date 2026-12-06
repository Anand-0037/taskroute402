// Multi-agent sourcing previews. A plan is not a qualified or payable order.

export type JobStepStatus = "ready" | "live-agent" | "account";

export type JobStep = {
  id: string;
  title: string;
  output: string;
  agent: string;
  model?: string;
  endpoint: string;
  network: string;
  networkLabel: string;
  costUsd: number | null;
  priceLabel: string;
  status: JobStepStatus;
  evidence: string;
  alternatives: number;
};

export type JobPlan = {
  templateId: string;
  title: string;
  subject: string;
  steps: JobStep[];
  covered: number;
  supplierCostUsd: number;
  marginUsd: number;
  marginRate: number;
  buyerPriceUsd: number;
  buyerPriceHbar: string | null;
  usdPerHbar: string | null;
  networks: string[];
  separatePayments: number;
  verdict: string;
  readyNow: { label: string; task: string } | null;
  checkedAt: string;
};

type Template = { id: string; title: string; matches: RegExp };

export const jobTemplates: Template[] = [
  { id: "ugc-video", title: "UGC video ad",
    matches: /\b(?:ugc|user[- ]generated)\b|\b(?:video|reel|tiktok|short|clip|promo)\s+(?:ad|advert|advertisement|creative|campaign|for|about|promoting|of)\b|\b(?:ad|promo|marketing|product|explainer|launch|brand)\s+(?:videos?|reels?|clips?)\b/i },
  { id: "launch-kit", title: "Product launch kit",
    matches: /\b(?:launch|marketing|go[- ]to[- ]market|campaign|social media)\s+(?:kit|pack|package|campaign|assets|plan|content)\b/i },
];

export function jobTemplate(task: string) {
  const text = task.trim();
  if (text.length < 8 || text.length > 1500 || /^\s*(?:ask rhizo|rhizo chat)\s*:/i.test(text)) return null;
  return jobTemplates.find(template => template.matches.test(text)) ?? null;
}

export function jobSubject(task: string) {
  const match = /\b(?:for|about|promoting|featuring|of)\s+(?:my\s+|our\s+|the\s+|a\s+|an\s+)?([^.,;:!?\n]{2,80})/i.exec(task);
  const subject = match?.[1].replace(/\b(?:on|in|using|with)\s+(?:hedera|testnet|mainnet|tiktok|instagram|youtube)\b.*$/i, "").trim();
  return subject && subject.length >= 2 ? subject : "your product";
}

export function usd(value: number | null) {
  if (value === null) return "Price on request";
  return value < 0.01 ? "$" + value.toFixed(4) : "$" + value.toFixed(value < 1 ? 3 : 2);
}
