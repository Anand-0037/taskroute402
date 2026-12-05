import { capabilityResponse } from "@/lib/capabilities";

export function GET() {
  return Response.json(capabilityResponse);
}
