import type { CapabilityNetwork } from "./capabilities";

export type TaskPlan = {
  version: 1;
  capabilityId: string;
  objective: string;
  task: string;
  network: CapabilityNetwork;
  paid: boolean;
  steps: { id: string; label: string; dependsOn: string[]; charge: "free" | "required" | "conditional" }[];
};

export type TaskPlanResult =
  | { kind: "proposed"; plan: TaskPlan; source: "rules" | "groq" | "gemini" }
  | { kind: "clarify" | "unsupported" | "unavailable"; message: string };
