import { readQualifiedChallenge } from "./execution/qualified-route";
import { isTextDraft, passageTask } from "../lib/text-task";
import { createHash } from "node:crypto";
import { supplierAsset, supplierNetwork } from "./worker-supplier";
import { postUnsignedQuoteMetadata } from "./upstream-quote";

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
  return JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: 4096, stream: false });
}

export function rhizoCommitment(prompt: string) {
  return createHash("sha256").update(rhizoRequest(prompt)).digest("hex");
}

export async function readRhizoQuote(prompt: string, cap = rhizoSpendCap) {
  const request = { method: "POST" as const, body: rhizoRequest(prompt) };
  const beforeRequest = Date.now();
  const reply = await postUnsignedQuoteMetadata(endpoint, request.body);
  const header = reply.headers.get("payment-required");
  await reply.body?.cancel();
  if (reply.status !== 402 || !header) throw Error("Rhizo did not return an unsigned x402 challenge (HTTP " + reply.status + ").");
  const { paymentRequired, requirement } = readQualifiedChallenge(header, {
    endpoint, network: supplierNetwork, asset: supplierAsset, payTo: rhizoPayTo, feePayer: rhizoFeePayer,
    maxAmount: cap < rhizoSpendCap ? cap : rhizoSpendCap, minTimeoutSeconds: 300, maxTimeoutSeconds: 300,
  });
  return { provider: "rhizo" as const, endpoint, request, requirement, paymentRequired,
    amount: requirement.amount, costTinybars: requirement.amount, asset: requirement.asset, network: supplierNetwork,
    payTo: requirement.payTo, deadlineMs: beforeRequest + 300_000 } as const;
}

export function rhizoResult(value: unknown) {
  const completion = value as { model?: string; choices?: Array<{ finish_reason?: string;
    message?: { role?: string; content?: unknown } }> } | null;
  const choice = Array.isArray(completion?.choices) && completion.choices.length === 1 ? completion.choices[0] : null;
  const text = choice?.message?.content;
  const problem = completion?.model !== model ? "model " + String(completion?.model)
    : choice?.message?.role !== "assistant" ? "missing assistant message"
    : choice.finish_reason !== "stop" ? "finish_reason " + String(choice.finish_reason)
    : typeof text !== "string" || !text.trim() ? "empty content"
    : text.length > 8_000 ? "content too long" : null;
  if (problem) throw Error("Rhizo did not return a complete text response (" + problem + ").");
  if (typeof text !== "string") throw Error("Rhizo did not return a complete text response.");
  return text.trim();
}
