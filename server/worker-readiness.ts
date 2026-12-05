import { Pool } from "pg";

export const workerProtocolVersion = 3;
export const workerHeartbeatSeconds = 60;
const network = "hedera:testnet";
const sellerId = /^0\.0\.[1-9]\d*$/;
let pool: Pool | undefined;
let schema: Promise<void> | undefined;

function database() {
  if (!process.env.DATABASE_URL) throw Error("Worker heartbeat database is unavailable.");
  pool ??= new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 3000,
    statement_timeout: 3000,
    query_timeout: 4000,
    max: 2,
  });
  return pool;
}

async function ensureSchema(db: Pool) {
  schema ??= (async () => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(402046)");
      await client.query(
        "CREATE TABLE IF NOT EXISTS taskroute_worker_heartbeats (" +
        "seller text NOT NULL, network text NOT NULL, protocol_version integer NOT NULL, " +
        "observed_at timestamptz NOT NULL, PRIMARY KEY (seller, network, protocol_version))",
      );
      await client.query("ALTER TABLE taskroute_worker_heartbeats ADD COLUMN IF NOT EXISTS rhizo_enabled boolean NOT NULL DEFAULT false");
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

export async function publishWorkerHeartbeat(seller: string) {
  if (!sellerId.test(seller)) throw Error("A valid testnet seller is required for the worker heartbeat.");
  const db = database();
  await ensureSchema(db);
  await db.query(
    "INSERT INTO taskroute_worker_heartbeats (seller, network, protocol_version, observed_at, rhizo_enabled) " +
    "VALUES ($1, $2, $3, statement_timestamp(), $4) " +
    "ON CONFLICT (seller, network, protocol_version) DO UPDATE SET observed_at = EXCLUDED.observed_at, rhizo_enabled = EXCLUDED.rhizo_enabled",
    [seller, network, workerProtocolVersion, process.env.TASKROUTE_RHIZO_TESTNET === "true"],
  );
}

export async function workerReady(seller: string, requiresRhizo = false): Promise<boolean> {
  if (!sellerId.test(seller) || seller !== process.env.HEDERA_SELLER_ACCOUNT_ID ||
      !process.env.DATABASE_URL) return false;
  try {
    const result = await database().query(
      "SELECT 1 FROM taskroute_worker_heartbeats " +
      "WHERE seller = $1 AND network = $2 AND protocol_version = $3 " +
      "AND observed_at BETWEEN statement_timestamp() - make_interval(secs => $4) AND statement_timestamp() " +
      "AND (NOT $5::boolean OR rhizo_enabled)",
      [seller, network, workerProtocolVersion, workerHeartbeatSeconds, requiresRhizo],
    );
    return result.rowCount === 1;
  } catch {
    return false;
  }
}
