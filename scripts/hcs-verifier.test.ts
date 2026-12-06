import assert from "node:assert/strict";
import { test } from "node:test";
import { configuredHcsTopicId, hcsMirrorOrigin, readHcsLedger } from "../server/hcs/verifier";
import type { HcsOrderMessage, HcsSummaryMessage } from "../server/hcs/schema";

const topicId = "0.0.1234";
const seller = "0.0.5678";
const hash = "a".repeat(64);
const path = "/api/v1/topics/" + topicId + "/messages";
const next = path + "?limit=25&order=desc&timestamp=lt%3A1796553000.000000009";
const summary: HcsSummaryMessage = {
  version: 1, network: "hedera:testnet", type: "taskroute.ledger", seller,
  period: { from: "2026-12-05T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
  exportSha256: hash, orders: 1, reconciledOrders: 1, buyerPaymentsTinybars: "1000000",
  supplierDebitsTinybars: "500000", refundsTinybars: "0",
  contributionBeforeOperatingCostsTinybars: "-25000", disclaimer: "TESTNET_NOT_REAL_REVENUE",
};
const { version, network, period } = summary;
const order: HcsOrderMessage = {
  version, network, period, seller, exportSha256: hash, type: "taskroute.order",
  orderId: "00000000-0000-0000-0000-000000000002", status: "delivered", counterparty: "independent-attested",
  buyerTransaction: "0.0.2356-1796551000-000000001", supplierTransactions: ["0.0.5678-1796551000-000000002"],
  refundTransactions: [],
};

function row(input: unknown, sequenceNumber: number, fields: object = {}) {
  return {
    consensus_timestamp: "1796553000." + String(sequenceNumber).padStart(9, "0"),
    sequence_number: sequenceNumber, topic_id: topicId, payer_account_id: seller,
    message: Buffer.from(JSON.stringify(input)).toString("base64"), ...fields,
  };
}

function page(messages: object[], nextPage: string | null = null) {
  return Response.json({ messages, links: { next: nextPage } });
}

test("reads trustworthy summary and matching prior evidence across Mirror Node pages", async () => {
  const requests: string[] = [];
  const output = await readHcsLedger(topicId, {
    seller, exportSha256: hash, fetcher: async (request, init) => {
      requests.push(String(request));
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
      return requests.length === 1
        ? page([row(order, 12), row({ ...summary, exportSha256: "b".repeat(64) }, 11), row(summary, 9)], next)
        : page([row(order, 8, { payer_account_id: "0.0.9876" }),
          row(order, 7, { topic_id: "0.0.9876" }), row(order, 6, { chunk_info: { total: 2, number: 1 } }),
          row({ ...order, period: { ...period, from: "2026-12-01T00:00:00.000Z" } }, 5),
          row({ ...order, secret: "must not surface" }, 4), row(order, 3), row(order, 2),
          row(summary, 1, { message: "not!!base64" })]);
    },
  });
  assert.deepEqual(requests, [hcsMirrorOrigin + path + "?limit=25&order=desc", hcsMirrorOrigin + next]);
  assert.equal(output.coverageLimited, false);
  assert.equal(output.publications.length, 1);
  assert.equal(output.publications[0].summary.sequenceNumber, 9);
  assert.deepEqual(output.publications[0].orders, [{ message: order, sequenceNumber: 3, consensusTimestamp: "1796553000.000000003" }]);
  assert.doesNotMatch(JSON.stringify(output), /must not surface/);
});

test("restricts HCS topic config, response size and pagination targets", async () => {
  assert.equal(configuredHcsTopicId("0.0.1001"), "0.0.1001");
  assert.equal(configuredHcsTopicId("0.0.0"), null);
  assert.equal(configuredHcsTopicId("https://invalid.example/"), null);
  await assert.rejects(readHcsLedger("0.0.0"), /Invalid Hedera ledger configuration/);
  for (const bad of ["https://invalid.example" + next, next.replace(topicId, "0.0.22"),
    next.replace("limit=25", "limit=100"), next + "&order=asc"]) {
    let requests = 0;
    await assert.rejects(readHcsLedger(topicId, { fetcher: async () => {
      requests++;
      return page([], bad);
    } }), /Invalid Hedera ledger pagination/);
    assert.equal(requests, 1);
  }
  await assert.rejects(readHcsLedger(topicId, {
    fetcher: async () => Response.json({ messages: [{ message: "a".repeat(115_000) }], links: { next: null } }),
  }), /size limit/);
  await assert.rejects(readHcsLedger(topicId, {
    fetcher: async () => Response.json({ messages: [], links: { next: 2 } }),
  }), /Malformed Hedera ledger page/);
});

test("bounds history reads and does not claim unvisited coverage", async () => {
  let calls = 0;
  const ledger = await readHcsLedger(topicId, {
    fetcher: async () => page([], path + "?limit=25&order=desc&sequencenumber=lt%3A" + ++calls),
  });
  assert.equal(calls, 4);
  assert.equal(ledger.coverageLimited, true);
  assert.deepEqual(ledger.publications, []);
  await assert.rejects(readHcsLedger(topicId, { fetcher: async () => page([], next) }), /pagination repeated/);
});

test("the public API reports missing configuration and rejects invalid file commitments", async () => {
  const { GET } = await import("../app/api/ledger/hcs/route");
  const original = process.env.HEDERA_HCS_TOPIC_ID;
  try {
    delete process.env.HEDERA_HCS_TOPIC_ID;
    const api = "https://test.example/api/ledger/hcs";
    const missing = await GET(new Request(api));
    assert.equal(missing.status, 200);
    assert.deepEqual(await missing.json(), { kind: "unconfigured" });
    assert.equal((await GET(new Request(api + "?export=" + hash))).status, 404);
    assert.equal((await GET(new Request(api + "?export=" + "A".repeat(64)))).status, 400);
    assert.equal((await GET(new Request(api + "?export=" + hash + "&export=" + hash))).status, 400);
  } finally {
    if (original === undefined) delete process.env.HEDERA_HCS_TOPIC_ID;
    else process.env.HEDERA_HCS_TOPIC_ID = original;
  }
});
