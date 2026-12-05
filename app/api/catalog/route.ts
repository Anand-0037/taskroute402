import { isCapabilityNetwork, paymentNetwork } from "@/lib/capabilities";
import { searchCatalog } from "@/server/catalog";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const network = params.get("network") ?? paymentNetwork;
  const query = (params.get("q") ?? "").trim();
  const headers = { "Cache-Control": "no-store" };
  if (!isCapabilityNetwork(network) || query.length > 120) {
    return Response.json({ message: "Choose a Hedera network and use up to 120 search characters." }, { status: 400, headers });
  }
  try {
    const { available, ...result } = await searchCatalog(network, query);
    return Response.json({ network, query, ...result, paymentRequired: false }, { headers, status: available ? 200 : 503 });
  } catch {
    return Response.json({ message: "The x402 sources are unavailable. Try again shortly." }, { status: 503, headers });
  }
}
