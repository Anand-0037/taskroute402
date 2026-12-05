import assert from "node:assert/strict";
import { test } from "node:test";
import { evmAttemptKey, orderAccessKey, parseOrderReceipt, pendingNativeKey, restoreCheckout } from "../lib/wallet-receipt";

const origin = "https://taskroute.example";
const orderId = "00000000-0000-4000-8000-000000000001";
const access = { orderId, accessToken: "a".repeat(43) };
const legacy = { version: 1, network: "hedera:testnet", ...access };

test("imports legacy receipts and CLI receipts issued for this origin only", () => {
  assert.deepEqual(parseOrderReceipt(JSON.stringify(legacy), origin), access);
  assert.deepEqual(parseOrderReceipt(JSON.stringify({ ...legacy, origin }), origin), access);
  assert.equal(parseOrderReceipt(JSON.stringify({ ...legacy, origin }), "https://other.example"), null);
  assert.equal(parseOrderReceipt(JSON.stringify({ ...legacy, extra: true }), origin), null);
});

test("a corrupted receipt or native attempt does not hide an interrupted MetaMask payment", () => {
  const evm = { path: "/api/checkout/" + orderId + "/evm", body: "{}", header: "" };
  const native = { path: "/api/checkout/" + orderId, body: "{}", header: "signed" };
  const data = new Map([[orderAccessKey, "{"], [pendingNativeKey, "{"], [evmAttemptKey, JSON.stringify(evm)]]);
  const storage = { getItem: (key: string) => data.get(key) ?? null };

  assert.deepEqual(restoreCheckout(storage), { access: null, attempt: evm });
  data.set(orderAccessKey, JSON.stringify(access));
  assert.deepEqual(restoreCheckout(storage), { access, attempt: evm });
  data.set(pendingNativeKey, JSON.stringify(native));
  assert.deepEqual(restoreCheckout(storage), { access, attempt: native });
  data.set(pendingNativeKey, JSON.stringify({ ...native, path: "//example.com/api/checkout/" + orderId }));
  assert.deepEqual(restoreCheckout(storage), { access, attempt: evm });
});
