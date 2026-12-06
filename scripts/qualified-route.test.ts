import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readQualifiedChallenge, type QualifiedRoutePolicy } from "../server/execution/qualified-route";

const policy: QualifiedRoutePolicy = {
  endpoint: "https://supplier.example/quote/BTC-USD",
  network: "hedera:testnet", asset: "0.0.0", payTo: "0.0.101", feePayer: "0.0.202",
  minTimeoutSeconds: 30, maxTimeoutSeconds: 120, maxAmount: 1_000_000n,
};
const term = {
  scheme: "exact", network: policy.network, asset: policy.asset, amount: "1000000",
  payTo: policy.payTo, maxTimeoutSeconds: policy.maxTimeoutSeconds, extra: { feePayer: policy.feePayer },
};
const challenge = (updates: Record<string, unknown> = {}) => ({
  x402Version: 2, resource: { url: policy.endpoint, mimeType: "application/json" }, accepts: [term], ...updates,
});
const acceptedError = /exactly one approved payment term/;

test("accepts raw JSON and standard base64 and passes only the approved term forward", () => {
  const value = challenge({
    accepts: [null, { ...term, network: "hedera:mainnet" },
      { ...term, extra: { ...term.extra, injected: true } }],
    extensions: { injected: true },
  });
  // Scalar supplier extras are echoed back (x402 v2 sellers require them).
  const requirement = { ...term, extra: { ...term.extra, injected: true } };
  const expected = { requirement, paymentRequired: challenge({ accepts: [requirement] }) };
  assert.deepEqual(readQualifiedChallenge(JSON.stringify(value), policy), expected);
  const base64 = Buffer.from(JSON.stringify(value)).toString("base64");
  assert.deepEqual(readQualifiedChallenge(base64, policy), expected);
  assert.throws(() => readQualifiedChallenge("!" + base64, policy), /Malformed/);
});

test("rejects malformed or ambiguous challenges", () => {
  for (const header of ["", "{broken", "A".repeat(33_000), " ".repeat(33_000) + JSON.stringify(challenge()), "null", JSON.stringify(challenge({ x402Version: 1 })),
    JSON.stringify(challenge({ accepts: {} }))]) {
    assert.throws(() => readQualifiedChallenge(header, policy), /Malformed/);
  }
  assert.throws(() => readQualifiedChallenge(JSON.stringify(challenge({ accepts: [term, term] })), policy), acceptedError);
  assert.throws(() => readQualifiedChallenge(JSON.stringify(challenge({ accepts: [] })), policy), acceptedError);
});

test("pins the JSON resource and at most one reviewed same-origin wire alternative", () => {
  const resourceUrl = "https://supplier.example/quote/:pair";
  const alternate = { ...policy, resourceUrl };
  const forResource = (url: string, mimeType = "application/json") =>
    JSON.stringify(challenge({ resource: { url, mimeType } }));
  assert.equal(readQualifiedChallenge(forResource(policy.endpoint), alternate).paymentRequired.resource.url, policy.endpoint);
  assert.equal(readQualifiedChallenge(forResource(resourceUrl), alternate).paymentRequired.resource.url, resourceUrl);
  assert.throws(() => readQualifiedChallenge(forResource(resourceUrl), policy), /approved JSON resource/);
  assert.throws(() => readQualifiedChallenge(forResource(policy.endpoint + "?different=yes"), alternate), /approved JSON resource/);
  assert.throws(() => readQualifiedChallenge(forResource(policy.endpoint, "text/html"), policy), /approved JSON resource/);
  assert.throws(() => readQualifiedChallenge(forResource(policy.endpoint), {
    ...policy, resourceUrl: "https://elsewhere.example/quote/:pair",
  }), /Invalid qualified supplier policy/);
});

test("rejects altered payment terms and enforces amount and timeout bounds", () => {
  for (const changes of [
    { scheme: "upto" }, { network: "hedera:mainnet" }, { asset: "0.0.429274" }, { payTo: "0.0.999" },
    { extra: { feePayer: "0.0.999" } }, { extra: {} }, { extra: { ...term.extra, assetTransferMethod: "contractCall" } },
    { extra: { ...term.extra, assetTransferMethod: null } }, { amount: "1000001" },
    { amount: "0001" }, { amount: "0" }, { amount: 1 }, { amount: "9".repeat(20) },
    { maxTimeoutSeconds: 29 }, { maxTimeoutSeconds: 121 }, { maxTimeoutSeconds: 30.1 },
  ]) {
    assert.throws(() => readQualifiedChallenge(JSON.stringify(challenge({ accepts: [{ ...term, ...changes }] })), policy), acceptedError);
  }
  const minimal = { ...term, amount: "1", maxTimeoutSeconds: 30, extra: { ...term.extra, assetTransferMethod: "cryptoTransfer" } };
  assert.deepEqual(readQualifiedChallenge(JSON.stringify(challenge({ accepts: [minimal] })), policy).requirement, minimal);
});

test("refuses incompatible configured policy before handling the header", () => {
  for (const updates of [
    { endpoint: "http://supplier.example/quote" }, { endpoint: "https://user@supplier.example/quote" },
    { endpoint: policy.endpoint + "#fragment" }, { minTimeoutSeconds: 0 },
    { maxTimeoutSeconds: 301 }, { minTimeoutSeconds: 121 }, { maxAmount: 0n }, { maxAmount: 1n << 63n },
  ]) {
    assert.throws(() => readQualifiedChallenge(JSON.stringify(challenge()), { ...policy, ...updates }), /Invalid qualified supplier policy/);
  }
});

test("keeps a supplier's scalar extra terms so x402 v2 sellers can match the echoed payment", () => {
  const priced = { ...term, extra: { ...term.extra, usdAtomic: "3000" } };
  const { requirement } = readQualifiedChallenge(JSON.stringify(challenge({ accepts: [priced] })), policy);
  assert.equal(requirement.extra.usdAtomic, "3000");
  assert.equal(requirement.extra.feePayer, term.extra.feePayer);
  assert.equal(requirement.payTo, term.payTo);
});

test("rejects extra supplier terms that cannot be echoed exactly", () => {
  for (const unsupported of [{ context: { nested: true } }, { note: "x".repeat(257) }]) {
    const priced = { ...term, extra: { ...term.extra, ...unsupported } };
    assert.throws(() => readQualifiedChallenge(JSON.stringify(challenge({ accepts: [priced] })), policy));
  }
  assert.throws(() => readQualifiedChallenge(JSON.stringify(challenge({
    accepts: [{ ...term, injected: true }],
  })), policy));
});

test("a supplier transaction counts as never executed only well after Hedera's maximum valid window", async () => {
  const { supplierWindowClosed } = await import("../server/refunds");
  const start = 1_796_559_635;
  assert.equal(supplierWindowClosed("0.0.7162784-" + start + "-828801385", (start + 180) * 1000), false);
  assert.equal(supplierWindowClosed("0.0.7162784-" + start + "-828801385", (start + 180) * 1000 + 5 * 60_000), true);
  assert.equal(supplierWindowClosed("not-a-transaction", Date.now()), false);
});

test("a missing supplier transaction does not authorize a refund while the mirror lags", async t => {
  const { supplierRecordAbsent } = await import("../server/refunds");
  const transaction = "0.0.7162784-1796559611-667353422";
  let headSeconds = 1796559700;
  let history: string[] = [];
  let networkError = false;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    if (networkError) throw Error("mirror unavailable");
    const url = String(input);
    if (url.endsWith("/" + transaction)) return new Response(null, { status: 404 });
    if (url.includes("?limit=1&order=desc")) return Response.json({ transactions: [
      { consensus_timestamp: headSeconds + ".000000000" },
    ] });
    if (url.includes("?account.id=0.0.11730455")) return Response.json({
      transactions: history.map(transaction_id => ({ transaction_id })), links: { next: null },
    });
    throw Error("unexpected mirror request: " + url);
  });
  assert.equal(await supplierRecordAbsent(transaction, "0.0.11730455"), false);
  headSeconds = 1796559900;
  history = [transaction];
  assert.equal(await supplierRecordAbsent(transaction, "0.0.11730455"), false);
  history = [];
  assert.equal(await supplierRecordAbsent(transaction, "0.0.11730455"), true);
  networkError = true;
  assert.equal(await supplierRecordAbsent(transaction, "0.0.11730455"), false);
});
