export type OrderAccess = { orderId: string; accessToken: string };
export const maxReceiptBytes = 4096;
export const orderAccessKey = "taskroute-testnet-order";
export const pendingNativeKey = "taskroute-native-pending";
export const evmAttemptKey = "taskroute-metamask-pending";

const orderIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export function orderAccess(value: unknown): value is OrderAccess {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { orderId, accessToken } = value as Partial<OrderAccess>;
  return typeof orderId === "string" && orderIdPattern.test(orderId) &&
    typeof accessToken === "string" && tokenPattern.test(accessToken);
}

export function parseOrderReceipt(text: string, currentOrigin: string): OrderAccess | null {
  if (text.length > maxReceiptBytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!orderAccess(parsed) || !("version" in parsed) || parsed.version !== 1 ||
      !("network" in parsed) || parsed.network !== "hedera:testnet") {
    return null;
  }
  const expected = new Set(["version", "network", "orderId", "accessToken", "origin"]);
  if (Object.keys(parsed).some(key => !expected.has(key))) return null;
  if ("origin" in parsed && parsed.origin !== currentOrigin) return null;
  return { orderId: parsed.orderId, accessToken: parsed.accessToken };
}

export function restoreCheckout(storage: Pick<Storage, "getItem">) {
  function read(key: string): unknown {
    try {
      return JSON.parse(storage.getItem(key) ?? "null");
    } catch {
      return null;
    }
  }

  function payment(key: string, native: boolean) {
    const pending = read(key);
    if (!pending || typeof pending !== "object") return null;
    const { path, body, header } = pending as { path?: unknown; body?: unknown; header?: unknown };
    if (typeof path !== "string" || typeof body !== "string" || typeof header !== "string" ||
        Boolean(header) !== native || !path.startsWith("/api/checkout/")) return null;
    const id = path.slice("/api/checkout/".length, native ? undefined : -"/evm".length);
    if (!orderIdPattern.test(id) || (!native && !path.endsWith("/evm"))) return null;
    if (!native) {
      try {
        const payload: unknown = JSON.parse(body);
        if (!payload || typeof payload !== "object") return null;
      } catch {
        return null;
      }
    }
    return { path, body, header };
  }

  const saved = read(orderAccessKey);
  return {
    access: orderAccess(saved) ? saved : null,
    attempt: payment(pendingNativeKey, true) ?? payment(evmAttemptKey, false),
  };
}
