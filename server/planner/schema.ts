import { conditionalMarket, directoryExport, marketBrief, marketPairs, marketSnapshot, networkExchangeRate, rhizoChat } from "../../lib/capabilities";

export const supportedIds = [marketSnapshot.id, conditionalMarket.id, directoryExport.id,
  networkExchangeRate.id, marketBrief.id, rhizoChat.id] as const;
const fields = ["action", "capabilityId", "pair", "direction", "thresholdUsd", "topic", "csv", "unmet", "question"] as const;
const text = { type: ["string", "null"] };
export const proposalSchema = {
  type: "object", additionalProperties: false, required: fields,
  properties: {
    action: { type: "string", enum: ["propose", "clarify", "unsupported"] },
    capabilityId: { type: ["string", "null"], enum: [...supportedIds, null] },
    pair: { type: ["string", "null"], enum: [...marketPairs, null] },
    direction: { type: ["string", "null"], enum: ["above", "below", null] },
    thresholdUsd: text,
    topic: text,
    csv: { type: "boolean" },
    unmet: { type: "array", items: { type: "string" } },
    question: text,
  },
};

export type Proposal = {
  action: "propose" | "clarify" | "unsupported";
  capabilityId: typeof supportedIds[number] | null;
  pair: typeof marketPairs[number] | null;
  direction: "above" | "below" | null;
  thresholdUsd: string | null;
  topic: string | null;
  csv: boolean;
  unmet: string[];
  question: string | null;
};

function listed<T>(value: unknown, values: readonly T[]) {
  return values.some(item => item === value);
}

function smallText(value: unknown, length: number) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= length && !/[\x00-\x1f\x7f]/.test(value);
}

export function readProposal(value: unknown): Proposal | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const current = value as Record<string, unknown>;
  if (Object.keys(current).length !== fields.length || fields.some(key => !Object.hasOwn(current, key)) ||
      !listed(current.action, ["propose", "clarify", "unsupported"]) ||
      (current.capabilityId !== null && !listed(current.capabilityId, supportedIds)) ||
      (current.pair !== null && !listed(current.pair, marketPairs)) ||
      !listed(current.direction, ["above", "below", null]) ||
      (current.thresholdUsd !== null && !smallText(current.thresholdUsd, 22)) ||
      (current.topic !== null && !smallText(current.topic, 80)) ||
      (current.question !== null && !smallText(current.question, 180)) ||
      typeof current.csv !== "boolean" || !Array.isArray(current.unmet) ||
      current.unmet.length > 6 || !current.unmet.every(entry => smallText(entry, 80))) return null;
  return current as Proposal;
}
