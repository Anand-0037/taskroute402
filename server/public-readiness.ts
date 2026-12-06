import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { checkoutUpstream } from "./checkout-upstream";
import { database } from "./orders";
import { releaseCommit, reportReadinessError } from "./readiness-observations";
import { probeReadiness } from "./readiness-probe";

type Snapshot = Awaited<ReturnType<typeof probeReadiness>>;
type ReadinessProbe = (signal: AbortSignal) => Promise<Snapshot>;
const ttlMs = 5_000;
const refreshMs = 12_000;
const waiterMs = 1_500;

async function readSharedSnapshot(key: string, probe: ReadinessProbe, timeoutMs: number) {
  const pool = await database();
  const read = async () => {
    const before = Date.now();
    const result = await pool.query<{ snapshot: Snapshot; remaining: number }>(
      "SELECT snapshot, floor(extract(epoch FROM (expires_at-statement_timestamp()))*1000)::int AS remaining " +
      "FROM taskroute_readiness_snapshots WHERE cache_key=$1 AND expires_at>statement_timestamp() AND snapshot IS NOT NULL",
      [key],
    );
    const row = result.rows[0];
    return row && before + row.remaining > Date.now() ? { value: row.snapshot, until: before + row.remaining } : null;
  };

  const current = await read();
  if (current) return current;
  const token = randomUUID();
  const claim = await pool.query(
    "INSERT INTO taskroute_readiness_snapshots (cache_key, expires_at, refresh_token, refresh_until) " +
    "VALUES ($1, statement_timestamp(), $2, statement_timestamp()+make_interval(secs=>$3)) " +
    "ON CONFLICT (cache_key) DO UPDATE SET refresh_token=EXCLUDED.refresh_token, refresh_until=EXCLUDED.refresh_until " +
    "WHERE taskroute_readiness_snapshots.expires_at<=statement_timestamp() " +
    "AND taskroute_readiness_snapshots.refresh_until<=statement_timestamp() RETURNING cache_key",
    [key, token, refreshMs / 1000]);
  if (claim.rowCount !== 1) {
    const stop = Date.now() + waiterMs;
    do {
      await pause(125);
      const refreshed = await read();
      if (refreshed) return refreshed;
    } while (Date.now() < stop);
    return null;
  }

  try {
    const result = await boundedProbe(probe, timeoutMs);
    if (!result) return null;
    const before = Date.now();
    const update = await pool.query(
      "UPDATE taskroute_readiness_snapshots SET snapshot=$3, expires_at=statement_timestamp()+make_interval(secs=>$4), " +
      "refresh_token=NULL, refresh_until=statement_timestamp() WHERE cache_key=$1 AND refresh_token=$2 " +
      "AND refresh_until>statement_timestamp()",
      [key, token, JSON.stringify(result), ttlMs / 1000]);
    return update.rowCount === 1 && before + ttlMs > Date.now() ? { value: result, until: before + ttlMs } : null;
  } finally {
    await pool.query("UPDATE taskroute_readiness_snapshots SET refresh_token=NULL, refresh_until=statement_timestamp() " +
      "WHERE cache_key=$1 AND refresh_token=$2", [key, token]).catch(() => undefined);
  }
}

async function boundedProbe(probe: ReadinessProbe, timeoutMs: number) {
  const stop = new AbortController();
  try {
    return await Promise.race([probe(stop.signal), pause(timeoutMs, null, { signal: stop.signal })]);
  } finally {
    stop.abort();
  }
}

// This snapshot is for public status displays. It must not authorize settlement or fulfillment.
export function createPublicReadinessReader(probe: ReadinessProbe = probeReadiness, timeoutMs = refreshMs - 1_000) {
  let cached: { value: Snapshot; until: number } | null = null;
  let pending: Promise<Snapshot | null> | null = null;
  return async function read(): Promise<Snapshot | null> {
    if (cached && cached.until > Date.now()) return cached.value;
    const key = createHash("sha256").update(JSON.stringify([
      releaseCommit(), checkoutUpstream(), process.env.HEDERA_SELLER_ACCOUNT_ID,
      process.env.TASKROUTE_RHIZO_TESTNET, process.env.TASKROUTE_SCOUTBOOK_TESTNET, process.env.TASKROUTE_JOB_COST_TINYBARS,
    ])).digest("hex");
    pending ??= (async () => {
      if (process.env.DATABASE_URL) cached = await readSharedSnapshot(key, probe, timeoutMs);
      else {
        const value = await boundedProbe(probe, timeoutMs);
        cached = value && { value, until: Date.now() + ttlMs };
      }
      return cached?.value ?? null;
    })().catch(error => {
      reportReadinessError("public-readiness-cache", error);
      return null;
    }).finally(() => { pending = null; });
    return pending;
  };
}

export const publicReadiness = createPublicReadinessReader();
