import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import type { StoredOrder } from "./orders";
import { releaseCommit, reportReadinessError } from "./readiness-observations";
import { orderDbConnectTimeoutMs, orderDbQueryTimeoutMs, orderDbStatementTimeoutMs, workerQueueProgressSeconds } from "./worker-timing";

export const workerProtocolVersion = 13;
export const workerHeartbeatSeconds = 60;
const network = "hedera:testnet";
const sellerId = /^0\.0\.[1-9]\d*$/;
const processInstance = randomUUID();
let pool: Pool | undefined;
let schema: Promise<void> | undefined;

type HeartbeatState = {
  instanceId?: string;
  rhizoEnabled?: boolean;
  queueHealthy?: boolean;
  queueProgressAgeMs?: number | null;
};

export type WorkerHealth = {
  live: boolean;
  accepting: boolean;
  rhizoReady: boolean;
  queueProgressAt: Date | null;
  heartbeatAt: Date | null;
  liveProtocols: number[];
  liveBuilds: (string | null)[];
  acceptingBuilds: (string | null)[];
  observed: boolean;
};
const offline: WorkerHealth = {
  live: false, accepting: false, rhizoReady: false, queueProgressAt: null, heartbeatAt: null,
  liveProtocols: [], liveBuilds: [], acceptingBuilds: [], observed: false,
};

function database() {
  if (!process.env.DATABASE_URL) throw Error("Worker heartbeat database is unavailable.");
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: orderDbConnectTimeoutMs,
      statement_timeout: orderDbStatementTimeoutMs,
      query_timeout: orderDbQueryTimeoutMs,
      max: 2,
    });
    pool.on("error", error => reportReadinessError("worker-heartbeat-idle-connection", error));
  }
  return pool;
}

async function ensureSchema(db: Pool) {
  schema ??= (async () => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(402046)");
      await client.query(
        "CREATE TABLE IF NOT EXISTS taskroute_worker_instances (" +
        "seller text NOT NULL, network text NOT NULL, protocol_version integer NOT NULL, instance_id uuid NOT NULL, " +
        "observed_at timestamptz NOT NULL, queue_progress_at timestamptz, queue_healthy boolean NOT NULL, " +
        "rhizo_enabled boolean NOT NULL, PRIMARY KEY (seller, network, protocol_version, instance_id))",
      );
      await client.query("ALTER TABLE taskroute_worker_instances ADD COLUMN IF NOT EXISTS build_sha text");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  })().catch((error: unknown) => {
    schema = undefined;
    throw error;
  });
  await schema;
}

export async function publishWorkerHeartbeat(seller: string, {
  instanceId = processInstance,
  rhizoEnabled = process.env.TASKROUTE_RHIZO_TESTNET === "true",
  queueHealthy = true,
  queueProgressAgeMs = 0,
}: HeartbeatState = {}) {
  if (!sellerId.test(seller)) throw Error("A valid testnet seller is required for the worker heartbeat.");
  const db = database();
  await ensureSchema(db);
  await db.query(
    "INSERT INTO taskroute_worker_instances " +
    "(seller,network,protocol_version,instance_id,observed_at,queue_progress_at,queue_healthy,rhizo_enabled,build_sha) " +
    "VALUES ($1,$2,$3,$4,statement_timestamp(),statement_timestamp()-make_interval(secs => $5::double precision / 1000),$6,$7,$8) " +
    "ON CONFLICT (seller,network,protocol_version,instance_id) DO UPDATE SET observed_at=EXCLUDED.observed_at, " +
    "queue_progress_at=EXCLUDED.queue_progress_at,queue_healthy=EXCLUDED.queue_healthy,rhizo_enabled=EXCLUDED.rhizo_enabled,build_sha=EXCLUDED.build_sha",
    [seller, network, workerProtocolVersion, instanceId, queueProgressAgeMs, queueHealthy, rhizoEnabled, releaseCommit()],
  );
}

export async function workerHealth(seller: string): Promise<WorkerHealth> {
  if (!sellerId.test(seller) || seller !== process.env.HEDERA_SELLER_ACCOUNT_ID ||
      !process.env.DATABASE_URL) return offline;
  try {
    // Reading optional build_sha through JSON also supports workers started before this column existed.
    const { rows } = await database().query<WorkerHealth>(
      `WITH observations AS (
        SELECT protocol_version, observed_at, queue_progress_at, rhizo_enabled, queue_healthy,
          to_jsonb(i)->>'build_sha' AS sha,
          observed_at BETWEEN statement_timestamp()-make_interval(secs => $4) AND statement_timestamp() AS fresh
        FROM taskroute_worker_instances i WHERE seller=$1 AND network=$2
      ), workers AS (
        SELECT *, fresh AND protocol_version=$3 AS compatible,
          fresh AND protocol_version=$3 AND queue_healthy AND
          queue_progress_at BETWEEN statement_timestamp()-make_interval(secs => $5) AND statement_timestamp() AS ready
        FROM observations
      )
      SELECT true AS observed, COALESCE(bool_or(compatible), false) AS live,
        COALESCE(bool_or(ready), false) AS accepting,
        COALESCE(bool_or(ready AND rhizo_enabled), false) AS "rhizoReady",
        max(queue_progress_at) FILTER (WHERE compatible) AS "queueProgressAt",
        max(observed_at) AS "heartbeatAt",
        ARRAY(SELECT DISTINCT protocol_version FROM workers WHERE fresh ORDER BY protocol_version) AS "liveProtocols",
        ARRAY(SELECT DISTINCT CASE WHEN sha ~ '^[0-9a-f]{40}$' THEN sha END FROM workers WHERE compatible) AS "liveBuilds",
        ARRAY(SELECT DISTINCT CASE WHEN sha ~ '^[0-9a-f]{40}$' THEN sha END FROM workers WHERE ready) AS "acceptingBuilds"
      FROM workers`,
      [seller, network, workerProtocolVersion, workerHeartbeatSeconds, workerQueueProgressSeconds],
    );
    return rows[0] ?? offline;
  } catch (error) {
    if ((error as { code?: string })?.code === "42P01") return { ...offline, observed: true };
    reportReadinessError("worker-heartbeat", error);
    return offline;
  }
}

export async function workerReady(seller: string, requiresRhizo = false): Promise<boolean> {
  const health = await workerHealth(seller);
  return requiresRhizo ? health.rhizoReady : health.accepting;
}

export function conditionalWorkerAccepting(health: WorkerHealth) {
  const expectedBuild = releaseCommit();
  return expectedBuild !== null && health.accepting && health.liveProtocols.length === 1 && health.liveProtocols[0] === workerProtocolVersion &&
    health.acceptingBuilds.length > 0 && health.acceptingBuilds.every(build => build === expectedBuild);
}

export async function conditionalWorkerReady(seller: string) {
  return conditionalWorkerAccepting(await workerHealth(seller));
}

export function mixedWorkerAccepting(health: WorkerHealth, requiresRhizo = false) {
  const expectedBuild = releaseCommit();
  return (!requiresRhizo || (process.env.TASKROUTE_RHIZO_TESTNET === "true" && health.rhizoReady)) &&
    expectedBuild !== null && conditionalWorkerAccepting(health) &&
    health.liveBuilds.length > 0 && health.liveBuilds.every(build => build === expectedBuild);
}

export async function mixedWorkerReady(seller: string, requiresRhizo = false) {
  return mixedWorkerAccepting(await workerHealth(seller), requiresRhizo);
}

export function composedWorkerAccepting(health: WorkerHealth) {
  return mixedWorkerAccepting(health, true);
}

export async function composedWorkerReady(seller: string) {
  return composedWorkerAccepting(await workerHealth(seller));
}

export async function scoutbookComposedWorkerReady(seller: string, requiresRhizo: boolean) {
  return process.env.TASKROUTE_SCOUTBOOK_TESTNET === "true" && mixedWorkerReady(seller, requiresRhizo);
}

export async function orderWorkerReady(order: Pick<StoredOrder, "pay_to" | "supplier_provider" | "subcontract_kind" | "composed_requires_rhizo">) {
  if (order.subcontract_kind === "mixed_work") {
    return order.supplier_provider === "scoutbook" ? scoutbookComposedWorkerReady(order.pay_to, false)
      : mixedWorkerReady(order.pay_to, order.supplier_provider === "rhizo");
  }
  if (order.subcontract_kind === "scoutbook_feed") {
    return process.env.TASKROUTE_SCOUTBOOK_TESTNET === "true" && mixedWorkerReady(order.pay_to);
  }
  if (order.subcontract_kind === "composed_scoutbook") return scoutbookComposedWorkerReady(order.pay_to, true);
  if (order.subcontract_kind === "composed_independent_scoutbook") {
    return typeof order.composed_requires_rhizo === "boolean" &&
      scoutbookComposedWorkerReady(order.pay_to, order.composed_requires_rhizo);
  }
  if (order.subcontract_kind === "composed_work") return composedWorkerReady(order.pay_to);
  if (order.subcontract_kind === "conditional_market") return conditionalWorkerReady(order.pay_to);
  return workerReady(order.pay_to, order.supplier_provider === "rhizo" || order.subcontract_kind === "market_brief");
}

export async function retireWorkerHeartbeat(seller: string) {
  await database().query(
    "DELETE FROM taskroute_worker_instances WHERE seller=$1 AND network=$2 AND protocol_version=$3 AND instance_id=$4",
    [seller, network, workerProtocolVersion, processInstance],
  );
}

export async function runWorkerHeartbeat(
  publish: () => Promise<void>, signal: AbortSignal, intervalMs: number, reportError: (error: unknown) => void,
) {
  while (!signal.aborted) {
    try {
      await publish();
    } catch (error) {
      reportError(error);
    }
    if (!signal.aborted) await delay(intervalMs, undefined, { signal }).catch(() => undefined);
  }
}

