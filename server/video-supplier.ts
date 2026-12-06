import type { VideoSupplierOffer } from "../lib/video-task";
import { decodeX402Header } from "./worker-supplier";

const endpoint = "https://api.x402video.com/generate/seedance-fast/5s-720p";
const network = "eip155:8453";
const asset = "0x833589fcD6eDb6E08f4c7C32D4f71b54bdA02913".toLowerCase();
const payTo = "0x1fbcb8ca44d5047e7519823d24c6b30f1658cb4a";

// The same public probe is used for every request. Buyer briefs never leave TaskRoute here.
const sample = {
  prompt: "A short handheld product shot of an unbranded steel water bottle.",
  ratio: "9:16",
};

export async function readVideoSupplierOffer(): Promise<VideoSupplierOffer> {
  const reply = await fetch(endpoint, {
    method: "POST", body: JSON.stringify(sample),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(4500),
  });
  const header = reply.headers.get("payment-required");
  await reply.body?.cancel();
  if (reply.status !== 402 || !header) throw new Error("Video supplier did not return an unsigned challenge");
  const challenge = decodeX402Header(header) as {
    x402Version?: unknown;
    resource?: { url?: unknown; mimeType?: unknown };
    accepts?: unknown;
  } | null;
  if (challenge?.x402Version !== 2 || challenge.resource?.url !== endpoint ||
      challenge.resource.mimeType !== "application/json" || !Array.isArray(challenge.accepts)) {
    throw new Error("Video supplier quoted a different resource");
  }
  const offers = challenge.accepts.filter((terms) => terms?.network === network && terms.scheme === "exact" &&
    typeof terms.asset === "string" && terms.asset.toLowerCase() === asset &&
    typeof terms.payTo === "string" && terms.payTo.toLowerCase() === payTo &&
    typeof terms.amount === "string" && /^[1-9]\d{0,11}$/.test(terms.amount) &&
    Number.isSafeInteger(terms.maxTimeoutSeconds) && terms.maxTimeoutSeconds >= 30 && terms.maxTimeoutSeconds <= 120);
  if (offers.length !== 1) throw new Error("Video supplier did not return a single supported Base USDC offer");
  return {
    provider: "x402video", network, asset: "USDC", amountAtomic: offers[0].amount,
    checkedAt: new Date().toISOString(), evidence: "live-challenge",
  };
}

let recent: { promise: Promise<VideoSupplierOffer | null>; until: number } | undefined;

export function checkVideoSupplierOffer() {
  if (!recent || recent.until <= Date.now()) {
    const entry = { promise: readVideoSupplierOffer().catch(() => {
      entry.until = Date.now() + 10_000;
      return null;
    }), until: Date.now() + 60_000 };
    recent = entry;
  }
  return recent.promise;
}
