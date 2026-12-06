import { createHash } from "node:crypto";
import { Pool } from "pg";
import type { HcsMessageEvidence, HcsTopicEvidence, Observation } from "./client";
import { hcsHash as hash, hcsEntityId as topic } from "./schema";

export type HcsPublicationPlan = {
  bytes: Buffer;
  reportSha256: string;
  seller: string;
  messages: { key: string; bytes: Buffer }[];
};
export type FeeLimits = { perMessage: bigint; total: bigint };
type Status = "pending" | "confirmed" | "review";
export type Publication = { topic_id: string; report_sha256: string; status: Status };
export type StoredMessage = {
  message_key: string;
  bytes: Buffer;
  transaction_id: string | null;
  status: Status;
  sequence_number: string | null;
  consensus_timestamp: string | null;
  fee_tinybars: string | null;
};
export type StoredCreation = {
  seller: string;
  transaction_id: string;
  submit_key: string;
  max_fee: string;
  topic_id: string | null;
  consensus_timestamp: string | null;
  fee_tinybars: string | null;
  status: Status;
};

const schema = `
  CREATE TABLE IF NOT EXISTS taskroute_hcs_topic_creation (
    seller text PRIMARY KEY, transaction_id text UNIQUE NOT NULL, submit_key text NOT NULL,
    max_fee bigint NOT NULL CHECK(max_fee>0), topic_id text UNIQUE,
    consensus_timestamp text, fee_tinybars bigint CHECK(fee_tinybars>=0), review_reason text,
    status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','review')),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp()
  );
  CREATE TABLE IF NOT EXISTS taskroute_hcs_publications (
    topic_id text NOT NULL, report_sha256 text NOT NULL,
    seller text NOT NULL, report_bytes bytea NOT NULL,
    per_message_fee_cap bigint NOT NULL CHECK (per_message_fee_cap>0),
    total_fee_cap bigint NOT NULL CHECK (total_fee_cap>=per_message_fee_cap),
    status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','review')),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY(topic_id, report_sha256)
  );
  CREATE TABLE IF NOT EXISTS taskroute_hcs_messages (
    topic_id text NOT NULL, report_sha256 text NOT NULL, message_key text NOT NULL,
    position integer NOT NULL CHECK(position>0), bytes bytea NOT NULL CHECK(octet_length(bytes) BETWEEN 1 AND 1024),
    transaction_id text UNIQUE, sequence_number bigint, consensus_timestamp text,
    fee_tinybars bigint CHECK(fee_tinybars>=0), review_reason text,
    status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','review')),
    PRIMARY KEY(topic_id, report_sha256, message_key),
    UNIQUE(topic_id, report_sha256, position),
    UNIQUE(topic_id, sequence_number),
    FOREIGN KEY(topic_id, report_sha256) REFERENCES taskroute_hcs_publications(topic_id, report_sha256)
  );`;

function connection() {
  if (!process.env.DATABASE_URL) throw Error("Set DATABASE_URL for the operator state.");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1,
    connectionTimeoutMillis: 4_000, statement_timeout: 8_000, query_timeout: 10_000 });
  pool.on("error", () => {});
  return pool;
}

export function hcsStore(pool: Pool) {
  return {
    async initialize() {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query("SELECT pg_advisory_xact_lock(402510)");
        await db.query(schema);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        db.release();
      }
    },
    async prepare(topicId: string, plan: HcsPublicationPlan, limits: FeeLimits) {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        const ids = [topicId, plan.reportSha256];
        await db.query(
          "INSERT INTO taskroute_hcs_publications (topic_id,report_sha256,seller,report_bytes,per_message_fee_cap,total_fee_cap) " +
          "VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
          [...ids, plan.seller, plan.bytes, limits.perMessage.toString(), limits.total.toString()],
        );
        const saved = (await db.query<Publication & { seller: string; report_bytes: Buffer; per_message_fee_cap: string; total_fee_cap: string }>(
          "SELECT * FROM taskroute_hcs_publications WHERE topic_id=$1 AND report_sha256=$2 FOR UPDATE", ids,
        )).rows[0];
        if (!saved || saved.seller !== plan.seller || !saved.report_bytes.equals(plan.bytes) ||
            saved.per_message_fee_cap !== limits.perMessage.toString() || saved.total_fee_cap !== limits.total.toString()) {
          throw Error("Use the original export and fee caps to resume its HCS publication.");
        }
        for (const [index, message] of plan.messages.entries()) {
          await db.query("INSERT INTO taskroute_hcs_messages (topic_id,report_sha256,message_key,position,bytes) " +
            "VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [...ids, message.key, index + 1, message.bytes]);
        }
        const { rows } = await db.query<StoredMessage>(
          "SELECT message_key,bytes,transaction_id,status,sequence_number,consensus_timestamp,fee_tinybars " +
          "FROM taskroute_hcs_messages WHERE topic_id=$1 AND report_sha256=$2 ORDER BY position", ids,
        );
        if (rows.length !== plan.messages.length || rows.some((row, index) =>
          row.message_key !== plan.messages[index].key || !row.bytes.equals(plan.messages[index].bytes))) {
          throw Error("Stored message bytes do not match the requested publication.");
        }
        await db.query("COMMIT");
        return rows;
      } catch (error) {
        await db.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        db.release();
      }
    },
    async claimMessage(topicId: string, digest: string, key: string, transactionId: string) {
      const result = await pool.query(
        "UPDATE taskroute_hcs_messages AS target SET transaction_id=$4 " +
        "WHERE topic_id=$1 AND report_sha256=$2 AND message_key=$3 AND status='pending' AND transaction_id IS NULL " +
        "AND NOT EXISTS (SELECT 1 FROM taskroute_hcs_messages AS earlier " +
        "WHERE earlier.topic_id=target.topic_id AND earlier.report_sha256=target.report_sha256 " +
        "AND earlier.position<target.position AND earlier.status<>'confirmed')",
        [topicId, digest, key, transactionId],
      );
      return result.rowCount === 1;
    },
    async recordMessage(topicId: string, digest: string, key: string, transactionId: string,
      result: Exclude<Observation<HcsMessageEvidence>, { status: "pending" }>) {
      const confirmed = result.status === "confirmed";
      const evidence = confirmed ? result.evidence : null;
      await pool.query(
        "UPDATE taskroute_hcs_messages SET status=$5, sequence_number=$6, consensus_timestamp=$7, fee_tinybars=$8, review_reason=$9 " +
        "WHERE topic_id=$1 AND report_sha256=$2 AND message_key=$3 AND transaction_id=$4 AND status='pending'",
        [topicId, digest, key, transactionId, result.status, evidence?.sequenceNumber ?? null, evidence?.consensusTimestamp ?? null,
          (result.status === "review" ? result.feeTinybars : evidence?.feeTinybars) ?? null, confirmed ? null : result.reason],
      );
    },
    async report(topicId: string, digest: string) {
      const ids = [topicId, digest];
      await pool.query(
        "UPDATE taskroute_hcs_publications SET status=CASE WHEN EXISTS (SELECT 1 FROM taskroute_hcs_messages " +
        "WHERE topic_id=$1 AND report_sha256=$2 AND status='review') THEN 'review' " +
        "WHEN NOT EXISTS (SELECT 1 FROM taskroute_hcs_messages WHERE topic_id=$1 AND report_sha256=$2 AND status<>'confirmed') " +
        "THEN 'confirmed' ELSE 'pending' END WHERE topic_id=$1 AND report_sha256=$2 AND status='pending'", ids,
      );
      const status = (await pool.query<Publication>(
        "SELECT topic_id,report_sha256,status FROM taskroute_hcs_publications WHERE topic_id=$1 AND report_sha256=$2", ids,
      )).rows[0];
      if (!status) throw Error("HCS publication state unavailable.");
      const { rows } = await pool.query<Omit<StoredMessage, "bytes">>(
        "SELECT message_key,transaction_id,status,sequence_number,consensus_timestamp,fee_tinybars " +
        "FROM taskroute_hcs_messages WHERE topic_id=$1 AND report_sha256=$2 ORDER BY position", ids,
      );
      return { ...status, messages: rows,
        confirmedPublicationFeesTinybars: rows.reduce((sum, row) => sum + BigInt(row.fee_tinybars ?? "0"), 0n).toString(),
        submittedWithUnknownFee: rows.filter(row => row.transaction_id && row.fee_tinybars === null).length };
    },
    async creation(seller: string) {
      try {
        return (await pool.query<StoredCreation>("SELECT * FROM taskroute_hcs_topic_creation WHERE seller=$1", [seller])).rows[0] ?? null;
      } catch (error) {
        if ((error as { code?: string })?.code === "42P01") return null;
        throw error;
      }
    },
    async claimCreation(seller: string, transactionId: string, submitKey: string, maxFee: bigint) {
      const result = await pool.query("INSERT INTO taskroute_hcs_topic_creation (seller,transaction_id,submit_key,max_fee) " +
        "VALUES ($1,$2,$3,$4) ON CONFLICT (seller) DO NOTHING", [seller, transactionId, submitKey, maxFee.toString()]);
      return result.rowCount === 1;
    },
    async recordCreation(seller: string, transactionId: string, result: Exclude<Observation<HcsTopicEvidence>, { status: "pending" }>) {
      const confirmed = result.status === "confirmed";
      const evidence = confirmed ? result.evidence : null;
      await pool.query("UPDATE taskroute_hcs_topic_creation SET status=$3,topic_id=$4,consensus_timestamp=$5,fee_tinybars=$6,review_reason=$7 " +
        "WHERE seller=$1 AND transaction_id=$2 AND status='pending'",
        [seller, transactionId, result.status, evidence?.topicId ?? null, evidence?.consensusTimestamp ?? null,
          (result.status === "review" ? result.feeTinybars : evidence?.feeTinybars) ?? null, confirmed ? null : result.reason]);
    },
  };
}

export type HcsStore = ReturnType<typeof hcsStore>;

export async function withHcsStore<T>(run: (store: HcsStore) => Promise<T>) {
  const pool = connection();
  try { return await run(hcsStore(pool)); } finally { await pool.end(); }
}

export async function readConfirmedHcsExport(topicId: string, reportSha256: string): Promise<Buffer | null> {
  if (!topic.test(topicId) || !hash.test(reportSha256) || !process.env.DATABASE_URL) return null;
  const pool = connection();
  try {
    const { rows } = await pool.query<{ report_bytes: Buffer }>(
      "SELECT p.report_bytes FROM taskroute_hcs_publications p JOIN taskroute_hcs_messages m USING (topic_id,report_sha256) " +
      "WHERE p.topic_id=$1 AND p.report_sha256=$2 AND p.status='confirmed' " +
      "AND m.message_key='summary' AND m.status='confirmed' AND m.sequence_number IS NOT NULL AND m.consensus_timestamp IS NOT NULL",
      [topicId, reportSha256],
    );
    const bytes = rows[0]?.report_bytes;
    return bytes && createHash("sha256").update(bytes).digest("hex") === reportSha256 ? bytes : null;
  } catch {
    return null;
  } finally {
    await pool.end();
  }
}
