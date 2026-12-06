import assert from "node:assert/strict";
import { test } from "node:test";
import { getScoutbookQuote, scoutbookFeePayer, scoutbookPayTo, scoutbookResult, scoutbookTransferMatches } from "../server/scoutbook";

const endpoint = "https://scoutbook-agent.fly.dev/testnet/api/feed";
const now = Date.parse("2026-12-06T10:00:00Z");
const at = "2026-12-06T09:50:00Z";
const term = {
  scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "5000000", payTo: scoutbookPayTo,
  maxTimeoutSeconds: 300, extra: { feePayer: scoutbookFeePayer },
};
const valid = {
  title: "Web3 builders challenge", url: "https://earn.superteam.fun/listing/web3-builders",
  deadline: "2026-12-10", source: "superteam", prizeUsd: 500, score: 61,
};

function feed(...items: unknown[]) {
  return { at, count: items.length, errors: [], items };
}

test("Scoutbook quotes only the exact approved native testnet term from an unsigned request", async t => {
  let challenge = { x402Version: 2, resource: { url: endpoint, mimeType: "application/json" },
    accepts: [term, { ...term, asset: "0.0.429274", amount: "3000" }] };
  const fetcher = t.mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
    assert.equal(url, endpoint);
    assert.equal(request.redirect, "error");
    assert.ok(!request.method || request.method === "GET");
    assert.equal(new Headers(request.headers).get("payment-signature"), null);
    return new Response(null, {
      status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64") },
    });
  });
  const quote = await getScoutbookQuote();
  assert.equal(quote.provider, "scoutbook");
  assert.equal(quote.endpoint, endpoint);
  assert.equal(quote.costTinybars, "5000000");
  assert.equal(quote.requirement.asset, "0.0.0");
  assert.deepEqual(quote.paymentRequired.accepts, [quote.requirement]);
  await assert.rejects(getScoutbookQuote("4999999"), /exactly one approved payment term/);
  challenge = { ...challenge, accepts: [term, term] };
  await assert.rejects(getScoutbookQuote(), /exactly one approved payment term/);
  challenge = { ...challenge, accepts: [{ ...term, payTo: "0.0.999" }] };
  await assert.rejects(getScoutbookQuote(), /exactly one approved payment term/);
  challenge = { ...challenge, accepts: [{ ...term, amount: "5000001" }] };
  await assert.rejects(getScoutbookQuote("8000000"), /exactly one approved payment term/);
  challenge = { ...challenge, accepts: [term], resource: { ...challenge.resource, url: endpoint.replace("https:", "http:") } };
  await assert.rejects(getScoutbookQuote(), /approved JSON resource/);
  assert.equal(fetcher.mock.callCount(), 6);
});

test("Scoutbook returns only distinct dated entries from supported publishers", () => {
  const entries = feed(valid,
    { ...valid, title: "Duplicate", url: valid.url + "/?ref=devnet" },
    { ...valid, title: "Wrong publisher", url: "https://earn.superteam.fun.example.org/listing/fake" },
    { ...valid, title: "Wrong source", source: "github" },
    { ...valid, title: "Past", url: valid.url + "-closed", deadline: "2026-12-05" },
    { ...valid, title: "Same day", url: valid.url + "-ambiguous", deadline: "2026-12-06" },
    { ...valid, title: "Impossible date", url: valid.url + "-bad-date", deadline: "2027-02-29" },
    { ...valid, title: "Undated", url: valid.url + "-undated", deadline: null },
    { ...valid, title: "Hidden\u202Ecapture", url: valid.url + "-hidden" },
    { ...valid, title: "Devpost event", source: "devpost", url: "https://web3-builders.devpost.com/?ref=engine" },
    ...Array.from({ length: 6 }, (_, i) => ({ ...valid, title: "Ranked " + i, url: valid.url + "-" + i })),
  );
  const result = scoutbookResult({ ...entries, errors: ["Private diagnostic details"] }, now);
  assert.match(result, /Web3 builders challenge/);
  assert.match(result, /Listed deadline: 2026-12-10/);
  assert.match(result, /Listed prize: \$500.00/);
  assert.match(result, /Scoutbook score: 61\/100/);
  assert.match(result, /https:\/\/web3-builders.devpost.com\n/);
  assert.match(result, /incomplete source coverage/);
  assert.match(result, /Ranked 2/);
  assert.doesNotMatch(result, /Ranked 3|Duplicate|Wrong publisher|Wrong source|Past|Same day|Impossible date|Undated|Hidden|Private diagnostic|ref=/);
});

test("Scoutbook rejects stale, overly future, incomplete and empty results", () => {
  const shape = feed(valid);
  for (const invalid of [
    { ...shape, at: "2026-12-06T07:59:59Z" },
    { ...shape, at: "2026-12-06T10:02:01Z" },
    { ...shape, count: 2 },
    { ...shape, errors: [null] },
    feed(...Array.from({ length: 101 }, () => valid)),
  ]) assert.throws(() => scoutbookResult(invalid, now), /fresh, valid feed envelope/);
  assert.throws(() => scoutbookResult(feed(), now), /future deadline/);
  assert.throws(() => scoutbookResult(feed({ ...valid, deadline: null }), now), /future deadline/);
});

test("Scoutbook requires a successful original seller debit and matching supplier credit", () => {
  const seller = "0.0.1844";
  const transaction = scoutbookFeePayer + "-1796500000-123456789";
  const confirmed = {
    transaction_id: transaction, name: "CRYPTOTRANSFER", result: "SUCCESS",
    transfers: [{ account: seller, amount: -5_000_000 }, { account: scoutbookPayTo, amount: 5_000_000 }],
  };
  assert.equal(scoutbookTransferMatches({ transactions: [confirmed] }, transaction, seller, "5000000"), true);
  assert.equal(scoutbookTransferMatches({ transactions: [confirmed] }, transaction, seller, "4999999"), false);
  assert.equal(scoutbookTransferMatches({ transactions: [confirmed] }, transaction, seller, "invalid"), false);
  assert.equal(scoutbookTransferMatches({ transactions: [confirmed] }, transaction + "0", seller, "5000000"), false);
  assert.equal(scoutbookTransferMatches({ transactions: [{ ...confirmed, result: "INSUFFICIENT_PAYER_BALANCE" }] },
    transaction, seller, "5000000"), false);
});
