import { readBoundedBody } from "./request-json";

const requestHeaders = ["authorization", "content-type", "payment-signature", "user-agent"] as const;
const responseHeaders = ["payment-required", "payment-response", "retry-after"] as const;
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const allowed = new RegExp("^/api/(?:quote|readiness|orders/" + uuid + "|checkout/" + uuid + "(?:/evm)?)$");

export function checkoutUpstream() {
  const url = URL.parse(process.env.TASKROUTE_CHECKOUT_UPSTREAM ?? "");
  if (!url || url.protocol !== "https:" || url.href !== url.origin + "/" || url.port) return null;
  const pinnedHost = process.env.TASKROUTE_CHECKOUT_ALLOWED_HOST?.trim().toLowerCase();
  if (!pinnedHost) {
    return /^[a-z0-9-]+\.trycloudflare\.com$/.test(url.hostname) ? url.origin : null;
  }

  const site = URL.parse(process.env.TASKROUTE_PUBLIC_URL ?? process.env.TASKROUTE_ORIGIN ?? "");
  const managedHost = /^[a-z0-9-]+\.(onrender\.com|up\.railway\.app)$/.test(url.hostname);
  const projectSubdomain = site?.protocol === "https:" && url.hostname.endsWith("." + site.hostname);
  return url.hostname === pinnedHost && url.hostname !== site?.hostname && (managedHost || projectSubdomain)
    ? url.origin : null;
}

export function relayUnavailable() {
  return Response.json({ message: "Testnet checkout is temporarily unavailable. If you already approved a payment, resume the same order." },
    { status: 503, headers: { "Cache-Control": "no-store" } });
}

export async function relayCheckout(path: string, request?: Request, body?: string, signal?: AbortSignal) {
  const origin = checkoutUpstream();
  if (!origin || !allowed.test(path)) throw Error("The checkout route is unavailable.");
  const method = request?.method ?? (body === undefined ? "GET" : "POST");
  const headers = new Headers({ Accept: "application/json" });
  for (const key of requestHeaders) {
    const value = request?.headers.get(key);
    if (value) headers.set(key, value);
  }
  if (!headers.has("content-type") && method === "POST") headers.set("content-type", "application/json");
  if (method === "POST" && request && body === undefined) {
    const parsed = await readBoundedBody(request);
    if (parsed.status !== 200) return Response.json({ message: parsed.message },
      { status: parsed.status, headers: { "Cache-Control": "no-store" } });
    body = parsed.value;
  }
  if (body !== undefined && Buffer.byteLength(body) > 16_384) {
    return Response.json({ message: "Checkout request is too large." }, { status: 413 });
  }
  const timeout = AbortSignal.timeout(method === "GET" && path === "/api/readiness" ? 7500 : 18000);
  const upstream = await fetch(origin + path, {
    method, headers, body, redirect: "error", cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const recoverable = upstream.status === 503 && path !== "/api/readiness";
  if ((upstream.status >= 500 && !recoverable) || !upstream.headers.get("content-type")?.includes("application/json")) {
    throw Error("The checkout worker returned an unavailable response.");
  }
  const returned = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  for (const key of responseHeaders) {
    const value = upstream.headers.get(key);
    if (value) returned.set(key, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: returned });
}
