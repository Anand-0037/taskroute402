import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { GET as termsGet, POST as evmPost } from "../app/api/checkout/[id]/evm/route";
import { POST as nativePost } from "../app/api/checkout/[id]/route";
import { GET as receiptGet } from "../app/api/orders/[id]/route";
import { workerProtocolVersion } from "../server/worker-readiness";
import { publicCheckoutBlocker } from "../server/checkout-readiness";
import { probeReadiness } from "../server/readiness-probe";

const id = "00000000-0000-4000-8000-000000000001";
const origin = "https://taskroute.example.org";
const checkout = "https://checkout.taskroute.example.org";
const native = "/api/checkout/" + id;
const evm = native + "/evm";
const receipt = "/api/orders/" + id;
const version = "a".repeat(40);
const other = "b".repeat(40);

function upstream(t: TestContext) {
  const settings = {
    TASKROUTE_CHECKOUT_UPSTREAM: checkout,
    TASKROUTE_CHECKOUT_ALLOWED_HOST: new URL(checkout).hostname,
    TASKROUTE_PUBLIC_URL: origin,
    TASKROUTE_BUILD_SHA: version,
  };
  const previous = Object.keys(settings).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const release = {
    webSha: version, checkoutSha: version, requiredWorkerProtocol: workerProtocolVersion,
    checkoutWorkerProtocol: workerProtocolVersion, workerProtocols: [workerProtocolVersion],
    acceptingWorkerShas: [version],
  };
  const state: { blocker: string | null } = { blocker: null };
  const seen: Array<{ path: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(target));
    assert.equal(url.origin, checkout);
    const path = url.pathname;
    seen.push({ path, init });
    if (path === "/api/readiness") {
      return Response.json({
        version, release, workerReady: { testnet: true },
        checkoutAvailable: { testnet: state.blocker === null },
        conditionalCheckoutAvailable: { testnet: true }, composedCheckoutAvailable: { testnet: true },
        mixedCheckoutAvailable: { testnet: true }, scoutbookCheckoutAvailable: { testnet: true },
        rhizoCheckoutAvailable: { testnet: true }, testnetCheckoutBlocker: state.blocker,
      });
    }
    const headers = new Headers(init?.headers);
    if (path === native && !headers.has("payment-signature")) {
      return Response.json({ message: "Unsigned challenge" }, { status: 402, headers: { "Payment-Required": "fixture-challenge" } });
    }
    assert.ok([native, evm, receipt].includes(path));
    return Response.json({ message: "Forwarded unchanged" });
  });
  return { release, seen, state };
}

const route = () => ({ params: Promise.resolve({ id }) });
function post(path: string, body: string, headers?: HeadersInit) {
  return new Request(origin + path, { method: "POST", body, headers });
}

test("only a matching checkout release accepts new native and MetaMask requests", async t => {
  const { release, seen } = upstream(t);
  release.acceptingWorkerShas = [version, other];
  const newNative = () => nativePost(post(native, '{"accountId":"0.0.42"}'), route());
  const newTerms = () => termsGet(new Request(origin + evm), route());
  const newPreparation = () => evmPost(post(evm, '{"prepare":true,"hash":"also-present","secret":"also-present"}'), route());

  const rejected = await Promise.all([newNative(), newTerms(), newPreparation()]);
  assert.deepEqual(rejected.map(result => result.status), [503, 503, 503]);
  const messages = await Promise.all(rejected.map(result => result.json()));
  assert.match(messages[0].message, /No payment was submitted/);
  assert.match(messages[1].message, /No payment was requested/);
  assert.match(messages[2].message, /No payment was requested/);
  assert.deepEqual(seen.map(entry => entry.path), Array(3).fill("/api/readiness"));
  assert.ok(rejected.every(result => result.headers.get("payment-required") === null));

  release.acceptingWorkerShas = [version];
  release.checkoutWorkerProtocol = workerProtocolVersion - 1;
  assert.equal((await newNative()).status, 503);
  assert.equal(seen.at(-1)?.path, "/api/readiness");

  release.checkoutWorkerProtocol = workerProtocolVersion;
  const challenge = await newNative();
  assert.equal(challenge.status, 402);
  assert.equal(challenge.headers.get("payment-required"), "fixture-challenge");
  assert.equal((await newTerms()).status, 200);
  assert.equal((await newPreparation()).status, 200);
  assert.deepEqual(seen.slice(-6).map(entry => entry.path),
    ["/api/readiness", native, "/api/readiness", evm, "/api/readiness", evm]);
});

test("recovery and receipts keep reaching their checkout origin during a release mismatch", async t => {
  const { release, seen } = upstream(t);
  release.workerProtocols = [workerProtocolVersion - 1];
  const originBody = '{ "accountId": "0.0.42" }';
  const nativeReply = await nativePost(post(native, originBody, { "Payment-Signature": "opaque-original-fixture" }), route());
  assert.equal(nativeReply.status, 200);
  assert.equal(seen[0].init?.body, originBody);
  assert.equal(new Headers(seen[0].init?.headers).get("payment-signature"), "opaque-original-fixture");

  const recoveryBody = JSON.stringify({ hash: "0x" + "1".repeat(64), secret: "2".repeat(64) });
  assert.equal((await evmPost(post(evm, recoveryBody), route())).status, 200);
  assert.equal(seen[1].init?.body, recoveryBody);

  const token = "Bearer " + "a".repeat(43);
  assert.equal((await receiptGet(new Request(origin + receipt, { headers: { Authorization: token } }), route())).status, 200);
  assert.equal(new Headers(seen[2].init?.headers).get("authorization"), token);
  assert.deepEqual(seen.map(entry => entry.path), [native, evm, receipt]);
});

test("the public website reports paused intake while keeping its existing order paths available", async t => {
  const { state, seen } = upstream(t);
  state.blocker = "paused";
  const status = await probeReadiness();
  assert.equal(status.testnetCheckoutBlocker, "paused");
  assert.equal(status.workerReady.testnet, true);
  assert.equal(status.checkoutAvailable.testnet, false);
  assert.equal(status.conditionalCheckoutAvailable.testnet, false);
  assert.equal(status.composedCheckoutAvailable.testnet, false);
  assert.equal(status.mixedCheckoutAvailable.testnet, false);
  assert.equal(status.scoutbookCheckoutAvailable.testnet, false);
  assert.equal(status.rhizoCheckoutAvailable.testnet, false);
  assert.equal(await publicCheckoutBlocker(), "paused");
  assert.equal(await publicCheckoutBlocker(true, false, true, "scoutbook"), "paused");

  assert.equal((await nativePost(post(native, '{"accountId":"0.0.42"}'), route())).status, 503);
  assert.equal((await termsGet(new Request(origin + evm), route())).status, 503);
  assert.equal((await evmPost(post(evm, '{"prepare":true}'), route())).status, 503);
  assert.ok(seen.every(entry => entry.path === "/api/readiness"));
  assert.equal((await receiptGet(new Request(origin + receipt), route())).status, 200);
  assert.equal(seen.at(-1)?.path, receipt);

  state.blocker = "unexpected-status";
  assert.equal((await probeReadiness()).testnetCheckoutBlocker, "worker");
});

test("split checkout stops oversized and malformed preparation bodies locally", async t => {
  const { seen } = upstream(t);
  const tooLarge = post(evm, JSON.stringify({ prepare: true, padding: "€".repeat(5500) }), { "Content-Length": "1" });
  assert.equal((await evmPost(tooLarge, route())).status, 413);
  assert.equal((await evmPost(post(evm, '{"prepare":'), route())).status, 400);
  assert.equal((await evmPost(post(evm, '[{"prepare":true}]'), route())).status, 400);
  assert.equal((await nativePost(post(native, " ".repeat(16_385)), route())).status, 413);
  assert.deepEqual(seen, []);
});
