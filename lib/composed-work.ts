export const composedWorkId = "composed-work";
export const scoutbookStepInput = "SCOUTBOOK";

export type ComposedPaidStep = {
  provider: "oracle7" | "rhizo" | "scoutbook";
  input: string;
  inputSource?: "prior_text";
  requestHash: string | null;
  budget: string;
  label: string;
};
