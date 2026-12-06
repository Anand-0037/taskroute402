import type { CapabilityNetwork } from "../../lib/capabilities";
import type { TaskPlanResult } from "../../lib/task-plan";
import { configuredBudget, finishPlannerCall, reservePlannerCall } from "./budget";
import { compileProposal, obviousPlannerOutcome, privateInput } from "./compiler";
import { apiKey, callPlannerProvider, isPlannerProvider, type PlannerProvider } from "./providers";
import { readProposal } from "./schema";

function configuredProviders() {
  const preferred = process.env.TASKROUTE_PLANNER_PROVIDER ?? "groq";
  const alternative = process.env.TASKROUTE_PLANNER_FALLBACK;
  if (!isPlannerProvider(preferred)) return [];
  return isPlannerProvider(alternative) && alternative !== preferred ? [preferred, alternative] : [preferred];
}

export async function planTask(input: { task: string; network: CapabilityNetwork; allowExternal: boolean }, benchmarkProvider?: PlannerProvider)
  : Promise<TaskPlanResult> {
  const known = obviousPlannerOutcome(input.task, input.network);
  if (known) return known.kind === "proposed" ? { ...known, source: "rules" } : known;
  if (!input.allowExternal || input.task.length > 480 || privateInput.test(input.task)) return {
    kind: "clarify", message: "Describe one outcome in up to 480 characters of public or non-sensitive text, and allow assisted planning to interpret it.",
  };
  const cap = configuredBudget();
  const providers = benchmarkProvider ? [benchmarkProvider] : configuredProviders();
  for (const provider of providers) {
    const key = apiKey(provider);
    if (!key) continue;
    const reservation = await reservePlannerCall(provider, cap);
    if (!reservation) continue;
    const result = await callPlannerProvider(provider, key, { task: input.task, network: input.network });
    const proposal = readProposal(result.reply);
    const compiled = compileProposal(input.task, input.network, proposal);
    await finishPlannerCall(reservation, provider, result.usage,
      result.providerFailed ? "provider_error" : !proposal ? "invalid" : compiled.kind);
    if (result.retryable) continue;
    if (result.providerFailed) break;
    return compiled.kind === "proposed" ? { ...compiled, source: provider } : compiled;
  }
  return { kind: "unavailable", message: "Assisted planning is temporarily unavailable. Use a supported request or try again later." };
}
