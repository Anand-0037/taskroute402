import assert from "node:assert/strict";
import { test } from "node:test";
import { backupCheckout, forgetCheckout, receiptPollDelay, remainingQuoteSeconds, restoreBackup, evmAttemptKey, orderAccessKey, parseOrderReceipt, pendingNativeKey, restoreCheckout } from "../lib/wallet-receipt";

const origin = "https://taskroute.example";
const orderId = "00000000-0000-4000-8000-000000000001";
const access = { orderId, accessToken: "a".repeat(43) };
const legacy = { version: 1, network: "hedera:testnet", ...access };

test("imports legacy receipts and CLI receipts issued for this origin only", () => {
  assert.deepEqual(parseOrderReceipt(JSON.stringify(legacy), origin), access);
  assert.deepEqual(parseOrderReceipt(JSON.stringify({ ...legacy, origin }), origin), access);
  assert.deepEqual(parseOrderReceipt(JSON.stringify({ ...legacy, origin,
    conditionalPolicy: { direction: "below", thresholdUsd: "45000" } }), origin),
  { ...access, conditionalPolicy: { direction: "below", thresholdUsd: "45000" } });
  assert.equal(parseOrderReceipt(JSON.stringify({ ...legacy, origin,
    conditionalPolicy: { direction: "below", thresholdUsd: "0" } }), origin), null);
  assert.equal(parseOrderReceipt(JSON.stringify({ ...legacy, origin }), "https://other.example"), null);
  assert.equal(parseOrderReceipt(JSON.stringify({ ...legacy, extra: true }), origin), null);
});

test("a corrupted receipt or native attempt does not hide an interrupted MetaMask payment", () => {
  const evm = { path: "/api/checkout/" + orderId + "/evm", body: JSON.stringify({ secret: "a".repeat(64) }), header: "" };
  const native = { path: "/api/checkout/" + orderId, body: JSON.stringify({ accountId: "0.0.1234" }), header: "signed" };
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


test("invalid saved payment bodies cannot lock checkout recovery", () => {
  const path = "/api/checkout/" + orderId;
  const evm = { path: path + "/evm", body: JSON.stringify({ secret: "a".repeat(64) }), header: "" };
  const native = { path, body: JSON.stringify({ accountId: "0.0.1234" }), header: "signed" };
  const tab = storageForTabs();
  for (const body of ["[]", "{}", '{"secret":"too-short"}', JSON.stringify({ secret: "a".repeat(64), hash: 5 })]) {
    tab.setItem(evmAttemptKey, JSON.stringify({ ...evm, body }));
    assert.equal(restoreCheckout(tab).attempt, null);
  }
  tab.setItem(pendingNativeKey, JSON.stringify({ ...native, body: '{"accountId":"0.0.0"}' }));
  tab.setItem(evmAttemptKey, JSON.stringify(evm));
  assert.deepEqual(restoreCheckout(tab).attempt, evm);
  const device = storageForTabs();
  backupCheckout(device, orderId, { access: null, attempt: { ...evm, body: "{}" } }, 10);
  assert.equal(restoreBackup(device, 11), null);
});

function storageForTabs(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; }, key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); }, clear: () => values.clear(),
  };
}

test("an opted-in buyer reopens the original commitment in a new tab and replaces it with a private receipt", () => {
  const device = storageForTabs();
  const tab = storageForTabs();
  const attempt = { path: "/api/checkout/" + orderId + "/evm", body: JSON.stringify({ secret: "f".repeat(64) }), header: "" };
  tab.setItem(evmAttemptKey, JSON.stringify(attempt));
  assert.equal(restoreBackup(device), null);
  backupCheckout(device, orderId, { access: null, attempt }, 100);
  tab.clear();
  assert.deepEqual(restoreCheckout(tab), { access: null, attempt: null });
  assert.deepEqual(restoreBackup(device, 101), { access: null, attempt });
  backupCheckout(device, orderId, { access, attempt: null }, 105);
  assert.deepEqual(restoreBackup(device, 106), { access, attempt: null });
  assert.equal([...Array(device.length).keys()].some(i => device.getItem(device.key(i)!)?.includes("secret")), false);
  forgetCheckout(device, orderId);
  assert.equal(restoreBackup(device, 107), null);
});

test("device recovery expires and prunes corrupt or cross-order records without touching other keys", () => {
  const device = storageForTabs();
  device.setItem("another-feature", "keep");
  backupCheckout(device, orderId, { access, attempt: null }, 5);
  assert.equal(restoreBackup(device, 5 + 86_400_000), null);
  const wrong = { ...access, orderId: "00000000-0000-4000-8000-000000000002" };
  backupCheckout(device, orderId, { access: wrong, attempt: null }, 5);
  assert.equal(restoreBackup(device, 6), null);
  assert.equal(device.length, 1);
  assert.equal(device.getItem("another-feature"), "keep");
});

test("timers decline an expired quote and back off when the receipt is unreachable or backgrounded", () => {
  assert.equal(remainingQuoteSeconds(new Date(25_000).toISOString(), 24_999), 1);
  assert.equal(remainingQuoteSeconds(new Date(25_000).toISOString(), 25_000), 0);
  assert.equal(remainingQuoteSeconds("bad", 25_000), 0);
  assert.equal(receiptPollDelay(0, false), 4000);
  assert.ok(receiptPollDelay(2, false) > receiptPollDelay(1, false));
  assert.equal(receiptPollDelay(0, true), 30_000);
  assert.equal(receiptPollDelay(20, true), 60_000);
});

test("a conditional policy survives tab and device payment recovery", () => {
  const device = storageForTabs();
  const tab = storageForTabs();
  const attempt = { path: "/api/checkout/" + orderId, body: '{"accountId":"0.0.1234"}', header: "fixture",
    conditionalPolicy: { direction: "below" as const, thresholdUsd: "50000" } };
  tab.setItem(pendingNativeKey, JSON.stringify(attempt));
  assert.deepEqual(restoreCheckout(tab).attempt, attempt);
  backupCheckout(device, orderId, { access: null, attempt }, 10);
  assert.deepEqual(restoreBackup(device, 11)?.attempt, attempt);
});
