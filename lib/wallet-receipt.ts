export type OrderAccess = { orderId: string; accessToken: string };
export const maxReceiptBytes = 4096;

const orderIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export function orderAccess(value: unknown): value is OrderAccess {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { orderId, accessToken } = value as Partial<OrderAccess>;
  return typeof orderId === "string" && orderIdPattern.test(orderId) &&
    typeof accessToken === "string" && tokenPattern.test(accessToken);
}

export function parseOrderReceipt(text: string): OrderAccess | null {
  if (text.length > maxReceiptBytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!orderAccess(parsed) || !("version" in parsed) || parsed.version !== 1 ||
      !("network" in parsed) || parsed.network !== "hedera:testnet" || Object.keys(parsed).length !== 4) {
    return null;
  }
  return { orderId: parsed.orderId, accessToken: parsed.accessToken };
}
