import { matchApprovedPaidStep, type ApprovedPaidStep } from "./approved-work";
import { getScoutbookQuote } from "./scoutbook";
import { dependentTextCommitment, parseTextFollowup } from "./composed-dependency";
import type { ComposedPaidStep } from "../lib/composed-work";
import { excludesPaidWork, splitTaskCommands, withoutRequestNetwork } from "../lib/request-kind";
import { marketBriefPair } from "../lib/market-brief";
import { readRhizoQuote, rhizoCommitment, rhizoProbe, rhizoSpendCap } from "./rhizo";
import { getSupplierQuote } from "./worker-supplier";

export function planComposedWork(task: string) {
  if (marketBriefPair(withoutRequestNetwork(task))) return null;
  const commands = splitTaskCommands(task);
  if (!commands || commands.some(command => command.kind !== "order")) return null;
  const matches = commands.map(command => matchApprovedPaidStep(command.command));
  const transform = commands.length === 2 ? parseTextFollowup(withoutRequestNetwork(commands[1].command)) : null;
  if (!transform && !matches.some(Boolean)) return null;
  const follower: ApprovedPaidStep | null = transform ? {
    provider: "rhizo", inputSource: "prior_text", input: JSON.stringify(transform),
    label: transform.kind === "translate" ? "A translation of the first result into " + transform.language
      : "A summary of the first result",
  } : null;
  const work = { deliverable: "Both requested results in one delivery",
    steps: commands.map((command, index) => ((index === 1 ? follower : null) ?? matches[index])?.label ?? command.task) };
  if (commands.length !== 2) return { kind: "unavailable", work,
    message: "Combined checkout currently supports two paid tasks. No quote was created for this request." } as const;
  if (commands[0].dependent || (commands[1].dependent && !follower)) return { kind: "clarify", work,
    message: "Describe the second output explicitly. TaskRoute supports translating or summarizing the first text result." } as const;
  const [first, independent] = matches;
  const second = follower ?? independent;
  const scoutbook = matches.some(step => step?.provider === "scoutbook");
  const scoutbookSummary = first?.provider === "scoutbook" && second?.provider === "rhizo" &&
    second.inputSource === "prior_text" && transform?.kind === "summarize";
  if (scoutbook && follower && !scoutbookSummary) return { kind: "unavailable", work,
    message: "TaskRoute can summarize a confirmed Scoutbook shortlist. Describe a separate result if it does not depend on the shortlist." } as const;
  if (!first || !second || (follower && first.provider !== "rhizo" && !scoutbookSummary) || excludesPaidWork.test(task)) return { kind: "unavailable", work,
    message: "An approved supplier must cover each part of the job within your requirements. No quote was created for this request." } as const;
  const commandText = (input: string) => input.replace(/^[A-Z]/, first => first.toLowerCase());
  if (first.provider === second.provider && commandText(first.input) === commandText(second.input)) return { kind: "clarify", work,
    message: "These two steps request the same result. Describe the distinct result you want from each step." } as const;
  return { kind: "ready", work, scoutbook,
    requiresRhizo: !scoutbook || first.provider === "rhizo" || second.provider === "rhizo",
    steps: [first, second] as const } as const;
}

export async function priceComposedWork(steps: readonly [ApprovedPaidStep, ApprovedPaidStep]) {
  const samples = new Map<string, ReturnType<typeof getSupplierQuote> | ReturnType<typeof readRhizoQuote> | ReturnType<typeof getScoutbookQuote>>();
  async function price(step: ApprovedPaidStep) {
    const key = step.provider === "oracle7" ? step.input : step.provider;
    const offer = samples.get(key) ?? (step.provider === "rhizo" ? readRhizoQuote(rhizoProbe)
      : step.provider === "scoutbook" ? getScoutbookQuote() : getSupplierQuote(step.input));
    samples.set(key, offer);
    const quote = await offer;
    const budget = step.provider === "rhizo" ? rhizoSpendCap : BigInt(quote.costTinybars);
    const stored: ComposedPaidStep = { ...step, budget: budget.toString(),
      requestHash: step.inputSource === "prior_text" ? dependentTextCommitment(step.input)
        : step.provider === "rhizo" ? rhizoCommitment(step.input) : null };
    return { quote, budget, stored };
  }
  const [first, second] = await Promise.allSettled([price(steps[0]), price(steps[1])]);
  if (first.status === "fulfilled" && second.status === "fulfilled") {
    return { kind: "ready", offers: [first.value, second.value] as const } as const;
  }
  const unavailableSteps = [first, second].flatMap((result, index) =>
    result.status === "rejected" ? [index + 1] : []);
  return { kind: "unavailable", unavailableSteps } as const;
}
