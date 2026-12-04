import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { checkChallenge, parseAmount } from "./wallet-bridge";

const resource = new URL("http://127.0.0.1:4318/api/checkout/123e4567-e89b-42d3-a456-426614174000");
const seller = "0.0.11730455";
const challenge: PaymentRequired = {
  x402Version: 2,
  resource: { url: resource.href },
  accepts: [{
    scheme: "exact",
    network: "hedera:testnet",
    asset: "0.0.0",
    payTo: seller,
    amount: "2000000",
    maxTimeoutSeconds: 120,
    extra: { feePayer: "0.0.7162784", assetTransferMethod: "cryptoTransfer" },
  }],
};

test("parses only positive decimal amounts within the 0.02 test HBAR cap", () => {
  assert.equal(parseAmount("0.02"), 2_000_000n);
  assert.equal(parseAmount("0.01000001"), 1_000_001n);
  for (const invalid of ["0", "0.00", "0.02000001", "1", "-0.01", ".02", "0.000000001", 0.02]) {
    assert.throws(() => parseAmount(invalid));
  }
});

test("accepts a matching TaskRoute loopback Hedera testnet payment challenge", () => {
  assert.equal(checkChallenge(challenge, resource, seller, 2_000_000n).payTo, seller);
});

test("rejects changes to origin, order, network, token, seller, sponsor, amount or transfer scheme", () => {
  const original = challenge.accepts[0];
  const changesToReject: Partial<PaymentRequirements>[] = [
    { network: "hedera:mainnet" }, { asset: "0.0.429274" }, { payTo: "0.0.512" }, { amount: "1999999" },
    { extra: { ...original.extra, feePayer: "0.0.29" } },
    { extra: { ...original.extra, assetTransferMethod: "transferExecutor" } },
  ];
  for (const changes of changesToReject) {
    assert.throws(() => checkChallenge({ ...challenge, accepts: [{ ...original, ...changes }] }, resource, seller, 2_000_000n));
  }
  for (const url of [resource.href.replace("127.0.0.1", "localhost"), resource.href + "1", resource.href + "?foo=bar"]) {
    assert.throws(() => checkChallenge({ ...challenge, resource: { url } }, resource, seller, 2_000_000n));
  }
  assert.throws(() => checkChallenge({ ...challenge, accepts: [original, original] }, resource, seller, 2_000_000n));
});
