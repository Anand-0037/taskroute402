import { orderDatabasePool } from "./orders";

let tableReady: Promise<unknown> | undefined;

// Every admitted discovery can make at most one paid intent call and one paid search call.
// Date comes from PostgreSQL so multiple web instances share one UTC allowance.
export async function admitExternalDiscovery() {
  const limit = Number(process.env.TASKROUTE_DISCOVERY_EXTERNAL_PER_DAY ?? "0");
  if (!process.env.DATABASE_URL || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
      !((process.env.TASKROUTE_DISCOVERY_LLM_API_KEY && process.env.TASKROUTE_DISCOVERY_LLM_MODEL) ||
        process.env.TASKROUTE_FIRECRAWL_API_KEY)) return false;
  try {
    const db = orderDatabasePool();
    tableReady ??= db.query(`CREATE TABLE IF NOT EXISTS taskroute_discovery_budget (
      id boolean PRIMARY KEY DEFAULT true CHECK (id),
      quota_day date NOT NULL,
      calls integer NOT NULL CHECK (calls > 0)
    )`).catch(error => {
      tableReady = undefined;
      throw error;
    });
    await tableReady;
    const admitted = await db.query(`INSERT INTO taskroute_discovery_budget (id, quota_day, calls)
      VALUES (true, (statement_timestamp() AT TIME ZONE 'UTC')::date, 1)
      ON CONFLICT (id) DO UPDATE SET quota_day=EXCLUDED.quota_day,
        calls=CASE WHEN taskroute_discovery_budget.quota_day=EXCLUDED.quota_day THEN taskroute_discovery_budget.calls+1 ELSE 1 END
      WHERE taskroute_discovery_budget.quota_day < EXCLUDED.quota_day OR
        (taskroute_discovery_budget.quota_day = EXCLUDED.quota_day AND taskroute_discovery_budget.calls < $1)
      RETURNING calls`, [limit]);
    return admitted.rowCount === 1;
  } catch {
    return false;
  }
}
