import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { PrivateKey, TopicCreateTransaction, TopicMessageSubmitTransaction, Transaction } from "@hiero-ledger/sdk";
import { Pool } from "pg";
import { feeCap, hcsTopicMemo, observeMessage, observeTopicCreation, prepareMessage, prepareTopicCreation,
  verifyTopic } from "../server/hcs/client";
import { createHcsTopic, publishHcsReport, totalPossibleFee } from "../server/hcs/publisher";
import { hcsStore, readConfirmedHcsExport, type HcsPublicationPlan } from "../server/hcs/store";

const topic = "0.0.155";
const seller = "0.0.144";
const seconds = "1796400000";
const consensus = seconds + ".000000100";
const id = (number: number) => seller + "-" + seconds + "-" + String(number).padStart(9, "0");
const limits = { perMessage: 100n, total: 200n };

test("the supported Hiero SDK prepares the exact capped HCS transactions before network execution", async context => {
  const key = PrivateKey.generateED25519();
  const wallet = { account: seller, key };
  const executed: Transaction[] = [];
  context.mock.method(Transaction.prototype, "execute", async function (this: Transaction) {
    executed.push(this);
    assert.ok(this.toBytes().length > 0, "The real SDK froze and serialized the fixture transaction.");
    return {};
  });
  context.mock.method(globalThis, "fetch", async () => assert.fail("SDK transaction preparation must stay offline"));

  const creation = prepareTopicCreation(wallet, 50_000_000n);
  await creation.submit();
  assert.equal(executed.length, 1);
  const created = executed[0];
  assert.ok(created instanceof TopicCreateTransaction);
  assert.equal(created.topicMemo, hcsTopicMemo);
  assert.equal(created.adminKey, null);
  assert.equal(created.submitKey?.toString(), key.publicKey.toString());
  assert.equal(created.maxTransactionFee?.toTinybars().toString(), "50000000");
  assert.equal(created.transactionId?.toString().replace(/@(\d+)\.(\d{9})$/, "-$1-$2"), creation.transactionId);

  const content = Buffer.alloc(1024, 0x61);
  const message = prepareMessage(wallet, topic, content, 2_000_000n);
  await message.submit();
  assert.equal(executed.length, 2, "Each prepared operation reaches execution exactly once.");
  const published = executed[1];
  assert.ok(published instanceof TopicMessageSubmitTransaction);
  assert.equal(published.topicId?.toString(), topic);
  assert.ok(published.message);
  assert.deepEqual(Buffer.from(published.message), content);
  assert.equal(published.maxChunks, 1);
  assert.equal(published.maxTransactionFee?.toTinybars().toString(), "2000000");
  assert.throws(() => prepareMessage(wallet, topic, Buffer.alloc(1025), 2_000_000n), /Invalid HCS topic or message size/);
});

test("HCS permission and fee gates reject invalid limits and fee-bearing or updatable topics", async context => {
  assert.equal(feeCap("100"), 100n);
  for (const value of ["0", "-1", "3e6", "1.1", "1\n", " 100"]) assert.throws(() => feeCap(value));
  assert.equal(totalPossibleFee(2, limits), 200n);
  assert.throws(() => totalPossibleFee(3, limits), /approved total fee cap/);
  const publicKey = PrivateKey.generateED25519().publicKey.toStringRaw();
  const topicResponse = { topic_id: topic, deleted: false, admin_key: null, fee_schedule_key: null,
    submit_key: { key: publicKey }, custom_fees: { fixed_fees: [] as object[] } };
  context.mock.method(globalThis, "fetch", async (url: unknown) => {
    assert.equal(String(url), "https://testnet.mirrornode.hedera.com/api/v1/topics/" + topic);
    return Response.json(topicResponse);
  });
  assert.equal(await verifyTopic(topic, publicKey), true);
  assert.equal(await verifyTopic(topic, "1".repeat(64)), false);
  topicResponse.custom_fees.fixed_fees.push({ amount: 10 });
  assert.equal(await verifyTopic(topic, publicKey), false);
});

test("HCS confirmation matches the exact topic, payer and bytes and waits for Mirror visibility", async context => {
  const publicKey = PrivateKey.generateED25519().publicKey.toStringRaw();
  const bytes = Buffer.from("proof");
  let lag = true;
  let corrupted = false;
  let creating = false;
  context.mock.method(globalThis, "fetch", async (url: unknown) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/transactions/" + id(1))) return Response.json({ transactions: [
      { name: creating ? "CONSENSUSCREATETOPIC" : "CONSENSUSSUBMITMESSAGE", nonce: 0, scheduled: false, transaction_id: id(1),
        entity_id: topic, result: "SUCCESS", consensus_timestamp: consensus, charged_tx_fee: 40 },
    ] });
    if (path.endsWith("/messages/" + consensus)) {
      if (lag) return new Response(null, { status: 404 });
      return Response.json({ topic_id: topic, consensus_timestamp: consensus,
        payer_account_id: seller, message: corrupted ? "YWJj" : bytes.toString("base64"), sequence_number: 15,
        chunk_info: { number: 1, total: 1,
          initial_transaction_id: { account_id: seller, nonce: 0, scheduled: false, transaction_valid_start: seconds + ".000000001" } } });
    }
    assert.ok(path.endsWith("/topics/" + topic));
    return Response.json({ topic_id: topic, deleted: false, admin_key: null, fee_schedule_key: null,
      submit_key: { key: publicKey }, custom_fees: { fixed_fees: [] } });
  });
  assert.equal((await observeMessage(id(1), topic, seller, bytes)).status, "pending");
  lag = false;
  assert.deepEqual(await observeMessage(id(1), topic, seller, bytes), {
    status: "confirmed", evidence: { transactionId: id(1), consensusTimestamp: consensus, feeTinybars: "40", sequenceNumber: "15" },
  });
  corrupted = true;
  assert.equal((await observeMessage(id(1), topic, seller, bytes)).status, "review");
  creating = true;
  assert.deepEqual(await observeTopicCreation(id(1), publicKey), {
    status: "confirmed", evidence: { transactionId: id(1), consensusTimestamp: consensus, feeTinybars: "40", topicId: topic },
  });
});

const fixture = process.env.TASKROUTE_TEST_DATABASE_URL;
test("the durable HCS publisher resumes the original ID, publishes evidence before the summary, and makes only confirmed bytes downloadable",
  { skip: !fixture }, async () => {
    const admin = new Pool({ connectionString: fixture });
    const schema = "hcs_publish_test_" + randomUUID().replaceAll("-", "");
    await admin.query("CREATE SCHEMA " + schema);
    const isolated = new URL(fixture!);
    isolated.searchParams.set("options", "-c search_path=" + schema);
    const db = new Pool({ connectionString: isolated.toString(), max: 2 });
    const store = hcsStore(db);
    const previousDatabase = process.env.DATABASE_URL;
    process.env.DATABASE_URL = isolated.toString();
    try {
      await store.initialize();
      await store.initialize();
      const bytes = Buffer.from('{"redacted":true}\n');
      const plan: HcsPublicationPlan = { bytes, reportSha256: createHash("sha256").update(bytes).digest("hex"),
        seller, messages: [{ key: "order:fixture", bytes: Buffer.from("order") }, { key: "summary", bytes: Buffer.from("summary") }] };
      await store.prepare(topic, plan, limits);
      // Simulate an interruption between claiming the ID and learning the broadcast outcome.
      assert.equal(await store.claimMessage(topic, plan.reportSha256, "summary", id(9)), false);
      const candidates = [id(1), id(6)];
      const claims = await Promise.all(candidates.map(candidate =>
        store.claimMessage(topic, plan.reportSha256, "order:fixture", candidate)));
      assert.equal(claims.filter(Boolean).length, 1);
      const originalId = candidates[claims[0] ? 0 : 1];

      const submissions: string[] = [];
      const observations: string[] = [];
      let reconciled = false;
      let prepared = 0;
      const chain = {
        approvedTopic: async () => true,
        prepare: (_topicId: string, value: Buffer) => ({
          transactionId: id(++prepared + 1),
          submit: async () => { submissions.push(value.toString()); },
        }),
        observe: async (transactionId: string) => {
          observations.push(transactionId);
          if (!reconciled) return { status: "pending" } as const;
          return { status: "confirmed", evidence: { transactionId, consensusTimestamp: consensus,
            feeTinybars: "20", sequenceNumber: transactionId === originalId ? "1" : "2" } } as const;
        },
      };
      const pending = await publishHcsReport(store, chain, topic, plan, limits);
      assert.equal(pending.status, "pending");
      assert.equal(pending.submittedWithUnknownFee, 1);
      assert.deepEqual(observations, [originalId]);
      assert.deepEqual(submissions, []);
      assert.equal(await readConfirmedHcsExport(topic, plan.reportSha256), null);
      await assert.rejects(publishHcsReport(store, chain, topic, plan, { perMessage: 90n, total: 200n }), /original export and fee caps/);

      reconciled = true;
      const completed = await publishHcsReport(store, chain, topic, plan, limits);
      assert.equal(completed.status, "confirmed");
      assert.equal(completed.confirmedPublicationFeesTinybars, "40");
      assert.deepEqual(observations, [originalId, originalId, id(2)]);
      assert.deepEqual(submissions, ["summary"]);
      assert.deepEqual(await readConfirmedHcsExport(topic, plan.reportSha256), bytes);

      await publishHcsReport(store, chain, topic, plan, limits);
      assert.equal(prepared, 1);
      assert.deepEqual(submissions, ["summary"]);

      const key = "2".repeat(64);
      let topicSubmissions = 0;
      await store.claimCreation(seller, id(3), key, 100n);
      const created = await createHcsTopic(store, {
        prepare: () => ({ transactionId: id(4), submit: async () => { topicSubmissions++; } }),
        observe: async transactionId => ({ status: "confirmed", evidence: {
          transactionId, consensusTimestamp: consensus, feeTinybars: "20", topicId: topic,
        } }),
      }, seller, key, 100n);
      assert.equal(created?.topic_id, topic);
      assert.equal(created?.transaction_id, id(3));
      assert.equal(topicSubmissions, 0);
    } finally {
      if (previousDatabase === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabase;
      await db.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  });
