import { readConditionalPolicy, type ConditionalPolicy } from "./conditional-market";
import { evmHash } from "./evm-checkout";

export type OrderAccess = { orderId: string; accessToken: string; conditionalPolicy?: ConditionalPolicy };
export const maxReceiptBytes = 4096;
export const orderAccessKey = "taskroute-testnet-order";
export const pendingNativeKey = "taskroute-native-pending";
export const evmAttemptKey = "taskroute-metamask-pending";

const orderIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export function orderAccess(value: unknown): value is OrderAccess {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { orderId, accessToken, conditionalPolicy } = value as Partial<OrderAccess>;
  return typeof orderId === "string" && orderIdPattern.test(orderId) &&
    typeof accessToken === "string" && tokenPattern.test(accessToken) &&
    (conditionalPolicy === undefined || readConditionalPolicy(conditionalPolicy) !== null);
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
  const expected = new Set(["version", "network", "orderId", "accessToken", "origin", "conditionalPolicy"]);
  if (Object.keys(parsed).some(key => !expected.has(key))) return null;
  if ("conditionalPolicy" in parsed && !readConditionalPolicy(parsed.conditionalPolicy)) return null;
  if ("origin" in parsed && parsed.origin !== currentOrigin) return null;
  const policy = readConditionalPolicy(parsed.conditionalPolicy);
  return { orderId: parsed.orderId, accessToken: parsed.accessToken, ...(policy && { conditionalPolicy: policy }) };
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
    const { path, body, header, conditionalPolicy } = pending as {
      path?: unknown; body?: unknown; header?: unknown; conditionalPolicy?: unknown;
    };
    const policy = readConditionalPolicy(conditionalPolicy);
    if (conditionalPolicy !== undefined && !policy) return null;
    if (typeof path !== "string" || typeof body !== "string" || typeof header !== "string" ||
        Boolean(header) !== native || !path.startsWith("/api/checkout/")) return null;
    const id = path.slice("/api/checkout/".length, native ? undefined : -"/evm".length);
    if (!orderIdPattern.test(id) || (!native && !path.endsWith("/evm"))) return null;
    try {
      const payload: unknown = JSON.parse(body);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
      if (native) {
        if (!("accountId" in payload) || typeof payload.accountId !== "string" ||
            !/^0[.]0[.][1-9][0-9]*$/.test(payload.accountId)) return null;
      } else if (!("secret" in payload) || typeof payload.secret !== "string" || !/^[a-f0-9]{64}$/.test(payload.secret) ||
          ("hash" in payload && (typeof payload.hash !== "string" || !evmHash.test(payload.hash)))) {
        return null;
      }
      return { path, body, header, ...(policy && { conditionalPolicy: policy }) };
    } catch {
      return null;
    }
  }

  const saved = read(orderAccessKey);
  return {
    access: orderAccess(saved) ? saved : null,
    attempt: payment(pendingNativeKey, true) ?? payment(evmAttemptKey, false),
  };
}

// Opt-in, same-origin recovery. Keep each order separate if the buyer has multiple tabs open.
const backupPrefix = "taskroute-testnet-recovery:v1:";
const recoveryLifetime = 24 * 60 * 60 * 1000;
export type PaymentAttempt = { path: string; body: string; header: string; conditionalPolicy?: ConditionalPolicy };
type Recovery = { access: OrderAccess | null; attempt: PaymentAttempt | null };

export function backupCheckout(storage: Storage, id: string, recovery: Recovery, now = Date.now()) {
  if (!orderIdPattern.test(id)) throw Error("Invalid recovery order.");
  storage.setItem(backupPrefix + id, JSON.stringify({ ...recovery, expires: now + recoveryLifetime }));
}

export function forgetCheckout(storage: Storage, id: string) {
  if (orderIdPattern.test(id)) storage.removeItem(backupPrefix + id);
}

export function restoreBackup(storage: Storage, now = Date.now()): Recovery | null {
  let latest: { recovery: Recovery; priority: number } | null = null;
  for (let index = storage.length - 1; index >= 0; index--) {
    const key = storage.key(index);
    if (!key?.startsWith(backupPrefix)) continue;
    try {
      const id = key.slice(backupPrefix.length);
      const record = JSON.parse(storage.getItem(key) ?? "null");
      if (!orderIdPattern.test(id) || !Number.isFinite(record?.expires) || record.expires <= now ||
          record.expires > now + recoveryLifetime) throw Error();
      const saved = restoreCheckout({ getItem: name => JSON.stringify(name === orderAccessKey ? record.access : record.attempt) });
      if (saved.access?.orderId !== id && saved.attempt?.path !== "/api/checkout/" + id &&
          saved.attempt?.path !== "/api/checkout/" + id + "/evm") throw Error();
      if (saved.access && saved.attempt) throw Error();
      const priority = record.expires + (saved.attempt ? recoveryLifetime : 0);
      if (!latest || priority > latest.priority) latest = { recovery: saved, priority };
    } catch {
      storage.removeItem(key);
    }
  }
  return latest?.recovery ?? null;
}

export function receiptPollDelay(failures: number, background: boolean) {
  return Math.max(background ? 30_000 : 4000, Math.min(60_000, 4000 * 2 ** Math.min(4, failures)));
}

export function remainingQuoteSeconds(expiresAt: string, now = Date.now()) {
  const expiry = Date.parse(expiresAt);
  return Number.isFinite(expiry) ? Math.max(0, Math.ceil((expiry - now) / 1000)) : 0;
}
