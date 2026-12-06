import { admitPublicRequest, admissionResponse } from "@/server/public-admission";
import { publicReadiness } from "@/server/public-readiness";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const admission = await admitPublicRequest("readiness", request);
  if (admission.kind !== "allowed") return admissionResponse(admission);
  const snapshot = await publicReadiness();
  return Response.json(snapshot ?? { message: "Readiness could not be checked. Try again shortly." },
    { status: snapshot ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}
