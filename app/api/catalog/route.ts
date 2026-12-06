import { admitPublicRequest, admissionResponse } from "@/server/public-admission";
import { isCapabilityNetwork, paymentNetwork } from "@/lib/capabilities";
import { catalogCsv, searchCatalog } from "@/server/catalog";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const network = params.get("network") ?? paymentNetwork;
  const query = (params.get("q") ?? "").trim();
  const format = params.get("format") ?? "json";
  const headers = { "Cache-Control": "no-store" };
  if (!isCapabilityNetwork(network) || query.length > 120) {
    return Response.json({ message: "Choose a Hedera network and use up to 120 search characters." }, { status: 400, headers });
  }
  if (format !== "json" && format !== "csv") return Response.json({ message: "Choose JSON or CSV." }, { status: 400, headers });
  const admission = await admitPublicRequest("discovery", request);
  if (admission.kind !== "allowed") return admissionResponse(admission);
  try {
    if (format === "csv") {
      const result = await catalogCsv(network, query);
      if (!result.available) throw Error("Catalog unavailable");
      return new Response(result.csv, { headers: {
        ...headers,
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="x402-' + network.replace(":", "-") + '.csv"',
        "X-Catalog-Partial": String(result.partial),
      } });
    }
    const { available, ...result } = await searchCatalog(network, query);
    return Response.json({ network, query, ...result, paymentRequired: false }, { headers, status: available ? 200 : 503 });
  } catch {
    return Response.json({ message: "The x402 sources are unavailable. Try again shortly." }, { status: 503, headers });
  }
}
