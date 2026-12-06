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
    accepts: [null, { ...term, network: "hedera:mainnet" }, { ...term, injected: true, extra: { ...term.extra, injected: true } }],
    extensions: { injected: true },
  });
  const expected = { requirement: term, paymentRequired: challenge() };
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
