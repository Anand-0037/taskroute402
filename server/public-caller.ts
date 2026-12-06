import { createHmac } from "node:crypto";
import { isIP } from "node:net";

export function publicCaller(request: Request, secret: string, purpose: string) {
  // Only the Vercel-managed ingress header identifies a network caller.
  if (process.env.VERCEL !== "1") return null;
  const address = request.headers.get("x-vercel-forwarded-for") ?? "";
  const version = isIP(address);
  if (!version) return null;
  let source = address;
  if (version === 6) {
    // Group an IPv6 client by /64. Canonicalize first so compressed forms share a quota.
    const hostname = URL.parse("http://[" + address + "]/")?.hostname;
    if (!hostname) return null;
    const normalized = hostname.slice(1, -1);
    const [left, right] = normalized.split("::");
    const head = left ? left.split(":") : [];
    const tail = right ? right.split(":") : [];
    const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail];
    if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
      const high = Number.parseInt(groups[6], 16);
      const low = Number.parseInt(groups[7], 16);
      source = [high >> 8, high & 255, low >> 8, low & 255].join(".");
    } else source = groups.slice(0, 4).join(":");
  }
  return createHmac("sha256", secret).update("taskroute-" + purpose + ":" + source).digest("hex");
}
