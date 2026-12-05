import { isTextDraft, passageTask } from "../lib/text-task";
import { createHash } from "node:crypto";
import type { PaymentRequired } from "@x402/core/types";
import { decodeX402Header, supplierAsset, supplierNetwork } from "./worker-supplier";
import { rhizoQuoteTimeoutMs } from "./worker-timing";

const endpoint = "https://api.rhizo.reza.dev/v1/chat/completions";
const model = "nvidia/nemotron-3-super-120b";
export const rhizoPayTo = "0.0.11716689";
export const rhizoFeePayer = "0.0.7162784";
export const rhizoSpendCap = 8_000_000n;
export const rhizoProbe = "Write a short welcome for a community meetup.";

export function rhizoPrompt(task: string) {
  if (isTextDraft(task) || passageTask(task)?.hasSource) return task.trim();
  const prompt = /^\s*(?:ask rhizo|rhizo chat)\s*:\s*([\s\S]+)$/i.exec(task)?.[1].trim();
  return prompt && prompt.length <= 1000 ? prompt : null;
}

export function rhizoRequest(prompt: string) {
  if (!prompt.trim() || prompt.length > 1000) throw Error("Expected a Rhizo prompt of at most 1000 characters.");
  return JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: 128, stream: false });
}

export function rhizoCommitment(prompt: string) {
  return createHash("sha256").update(rhizoRequest(prompt)).digest("hex");
}

export async function readRhizoQuote(prompt: string, cap = rhizoSpendCap) {
  const request = { method: "POST" as const, body: rhizoRequest(prompt) };
  const beforeRequest = Date.now();
  const reply = await fetch(endpoint, { ...request, headers: { Accept: "application/json", "Content-Type": "application/json" },
    signal: AbortSignal.timeout(rhizoQuoteTimeoutMs), redirect: "error", cache: "no-store" });
  const header = reply.headers.get("payment-required");
  await reply.body?.cancel();
  if (reply.status !== 402 || !header) throw Error("Rhizo did not return an unsigned x402 challenge.");
  const challenge = decodeX402Header(header) as PaymentRequired;
  if (challenge?.x402Version !== 2 || challenge.resource?.url !== endpoint ||
      challenge.resource.mimeType !== "application/json" || !Array.isArray(challenge.accepts)) {
    throw Error("Rhizo did not quote the approved resource.");
  }
  const eligible = challenge.accepts.filter(term => term?.scheme === "exact" && term.network === supplierNetwork &&
    term.asset === supplierAsset && term.payTo === rhizoPayTo && term.extra?.feePayer === rhizoFeePayer &&
    (term.extra.assetTransferMethod === undefined || term.extra.assetTransferMethod === "cryptoTransfer") &&
    typeof term.amount === "string" && /^[1-9]\d{0,7}$/.test(term.amount) && BigInt(term.amount) <= cap &&
    BigInt(term.amount) <= rhizoSpendCap && term.maxTimeoutSeconds === 300);
  if (eligible.length !== 1) throw Error("Rhizo terms do not match the approved testnet payment policy.");
  const [requirement] = eligible;
  const paymentRequired: PaymentRequired = { x402Version: 2, resource: challenge.resource, accepts: [requirement] };
  return { provider: "rhizo" as const, endpoint, request, requirement, paymentRequired,
    amount: requirement.amount, costTinybars: requirement.amount, asset: requirement.asset, network: supplierNetwork,
    payTo: requirement.payTo, deadlineMs: beforeRequest + 300_000 } as const;
}

export function rhizoResult(value: unknown) {
  const completion = value as { model?: string; choices?: Array<{ finish_reason?: string;
    message?: { role?: string; content?: unknown } }> } | null;
  const choice = Array.isArray(completion?.choices) && completion.choices.length === 1 ? completion.choices[0] : null;
  const text = choice?.message?.content;
  if (completion?.model !== model || choice?.message?.role !== "assistant" || choice.finish_reason !== "stop" ||
      typeof text !== "string" || !text.trim() || text.length > 8_000) throw Error("Rhizo did not return a complete text response.");
  return text.trim();
}
