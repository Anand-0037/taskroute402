import { scoutbookStepInput, type ComposedPaidStep } from "../lib/composed-work";
import { explanationPrompt, isRhizoRequest, withoutRequestNetwork } from "../lib/request-kind";
import { isScoutbookTask } from "../lib/scoutbook-task";
import { isTextDraft, passageTask } from "../lib/text-task";
import { planMarketTask } from "./market-task";
import { rhizoPrompt } from "./rhizo";

export type ApprovedPaidStep = Pick<ComposedPaidStep, "provider" | "input" | "label" | "inputSource">;

export function matchApprovedPaidStep(task: string, allowMarketThreshold = false): ApprovedPaidStep | null {
  if (isScoutbookTask(task)) return {
    provider: "scoutbook", input: scoutbookStepInput, label: "A ranked shortlist of sourced crypto contests and bounties",
  };
  const snapshot = planMarketTask(withoutRequestNetwork(task));
  if (snapshot && (!snapshot.thresholdDirection || allowMarketThreshold)) return {
    provider: "oracle7", input: snapshot.pair, label: snapshot.deliverable,
  };
  const passage = passageTask(task);
  const explanation = explanationPrompt(task);
  const prompt = explanation ?? rhizoPrompt(task);
  if (!prompt || !(passage?.hasSource || isTextDraft(task) || explanation || isRhizoRequest(task))) return null;
  return { provider: "rhizo", input: prompt, label: passage?.deliverable ??
    (explanation ? "A short AI explanation without web research" : isRhizoRequest(task) ? "One short text answer" : "A short plain-text draft") };
}
