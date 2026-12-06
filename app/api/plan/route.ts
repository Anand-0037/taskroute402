import { isCapabilityNetwork } from "@/lib/capabilities";
import { planTask } from "@/server/planner";
import { admitPublicRequest, admissionResponse } from "@/server/public-admission";
import { readBoundedJson } from "@/server/request-json";
import { reportReadinessError } from "@/server/readiness-observations";

export const runtime = "nodejs";

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const parsed = await readBoundedJson(request, 4096);
  if (parsed.status !== 200) return reply({ kind: "clarify", message: parsed.message }, parsed.status);
  const { task, network, allowExternal } = parsed.value;
  if (typeof task !== "string" || task.trim().length < 2 || task.length > 1500 ||
      !isCapabilityNetwork(network) || (allowExternal !== undefined && typeof allowExternal !== "boolean")) {
    return reply({ kind: "clarify", message: "Enter a task and select a Hedera network." }, 400);
  }
  const admission = await admitPublicRequest("planner", request);
  if (admission.kind !== "allowed") return admissionResponse(admission);
  try {
    const result = await planTask({ task: task.trim(), network, allowExternal: allowExternal === true });
    return reply(result, result.kind === "unavailable" ? 503 : 200);
  } catch (error) {
    reportReadinessError("task-planner", error);
    return reply({ kind: "unavailable", message: "Assisted planning is temporarily unavailable. Your wallet was not charged." }, 503);
  }
}
