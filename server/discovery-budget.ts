import { publicCaller } from "./public-caller";
import { orderDatabasePool } from "./orders";

let tableReady: Promise<unknown> | undefined;

// A quota entry allows at most one paid intent call and one paid web search.
export async function admitExternalDiscovery(request: Request) {
  const limit = Number(process.env.TASKROUTE_DISCOVERY_EXTERNAL_PER_DAY ?? "0");
  const secret = process.env.ORDER_ACCESS_SECRET;
  if (!process.env.DATABASE_URL || !secret || secret.length < 32 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
      !((process.env.TASKROUTE_DISCOVERY_LLM_API_KEY && process.env.TASKROUTE_DISCOVERY_LLM_MODEL) ||
        process.env.TASKROUTE_FIRECRAWL_API_KEY)) return false;
  const caller = publicCaller(request, secret, "discovery");
  if (!caller) return false;
  const callerLimit = Math.min(5, Math.max(1, Math.floor(limit / 10)));
  try {
    const db = orderDatabasePool();
    tableReady ??= db.query(`CREATE TABLE IF NOT EXISTS taskroute_discovery_budget (
      id boolean PRIMARY KEY DEFAULT true CHECK (id),
      quota_day date NOT NULL,
      calls integer NOT NULL CHECK (calls > 0)
    );
    CREATE TABLE IF NOT EXISTS taskroute_discovery_callers (
      caller text PRIMARY KEY,
      quota_day date NOT NULL,
      calls integer NOT NULL CHECK (calls > 0)
    )`).catch(error => {
      tableReady = undefined;
      throw error;
    });
    await tableReady;
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const global = await client.query<{ quota_day: string; calls: number }>(`INSERT INTO taskroute_discovery_budget (id, quota_day, calls)
        VALUES (true, (statement_timestamp() AT TIME ZONE 'UTC')::date, 1)
        ON CONFLICT (id) DO UPDATE SET quota_day=EXCLUDED.quota_day,
          calls=CASE WHEN taskroute_discovery_budget.quota_day=EXCLUDED.quota_day THEN taskroute_discovery_budget.calls+1 ELSE 1 END
        WHERE taskroute_discovery_budget.quota_day < EXCLUDED.quota_day OR
          (taskroute_discovery_budget.quota_day = EXCLUDED.quota_day AND taskroute_discovery_budget.calls < $1)
        RETURNING quota_day::text,calls`, [limit]);
      const day = global.rows[0]?.quota_day;
      if (!day) {
        await client.query("ROLLBACK");
        return false;
      }
      const byCaller = await client.query(`INSERT INTO taskroute_discovery_callers (caller, quota_day, calls)
        VALUES ($1, $2::date, 1)
        ON CONFLICT (caller) DO UPDATE SET quota_day=EXCLUDED.quota_day,
          calls=CASE WHEN taskroute_discovery_callers.quota_day=EXCLUDED.quota_day THEN taskroute_discovery_callers.calls+1 ELSE 1 END
        WHERE taskroute_discovery_callers.quota_day < EXCLUDED.quota_day OR
          (taskroute_discovery_callers.quota_day = EXCLUDED.quota_day AND taskroute_discovery_callers.calls < $3)`,
      [caller, day, callerLimit]);
      if (byCaller.rowCount !== 1) {
        await client.query("ROLLBACK");
        return false;
      }
      if (global.rows[0].calls === 1) {
        await client.query("DELETE FROM taskroute_discovery_callers WHERE quota_day < $1::date", [day]);
      }
      await client.query("COMMIT");
      return true;
    } catch {
      await client.query("ROLLBACK").catch(() => undefined);
      return false;
    } finally {
      client.release();
    }
  } catch {
    return false;
  }
}
