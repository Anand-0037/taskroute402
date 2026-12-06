import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { database } from "../orders";
import { maximumCost, plannerPricing, usageCost, type PlannerProvider, type Usage } from "./providers";

export function configuredBudget() {
  const value = process.env.TASKROUTE_PLANNER_DAILY_NANO_USD ?? "";
  return /^[1-9]\d{0,8}$/.test(value) ? Number(value) : 0;
}

export async function reservePlannerCall(provider: PlannerProvider, cap = configuredBudget()) {
  const maximum = maximumCost(provider);
  if (cap < maximum || !process.env.DATABASE_URL) return null;
  const client = await (await database()).connect();
  const id = randomUUID();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(402072)");
    const saved = await client.query(
      "INSERT INTO taskroute_planner_calls (id,provider,model,reserved_nano_usd) " +
      "SELECT $1,$2,$3,$4 FROM taskroute_planner_calls " +
      "WHERE started_at >= date_trunc('day', statement_timestamp(), 'UTC') " +
      "HAVING COALESCE(SUM(COALESCE(usage_nano_usd,reserved_nano_usd)),0)+$4::bigint <= $5::bigint",
      [id, provider, plannerPricing[provider].model, maximum, cap],
    );
    await client.query("COMMIT");
    return saved.rowCount === 1 ? id : null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function finishPlannerCall(id: string, provider: PlannerProvider, usage: Usage | null, outcome: string) {
  await (await database()).query(
    "UPDATE taskroute_planner_calls SET input_tokens=$2,output_tokens=$3,usage_nano_usd=$4,outcome=$5 " +
    "WHERE id=$1 AND provider=$6 AND outcome='pending'",
    [id, usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage ? usageCost(provider, usage) : null, outcome, provider],
  );
}

export async function readPlannerSpend(client: Pick<PoolClient, "query">, from: Date, to: Date) {
  const { rows: [schema] } = await client.query<{ present: boolean }>("SELECT to_regclass('taskroute_planner_calls') IS NOT NULL AS present");
  if (!schema.present) return null;
  const { rows } = await client.query(
    "SELECT provider,model,outcome,COUNT(*)::int AS calls,COUNT(usage_nano_usd)::int AS metered_calls, " +
    "COALESCE(SUM(input_tokens),0)::text AS input_tokens,COALESCE(SUM(output_tokens),0)::text AS output_tokens, " +
    "COALESCE(SUM(usage_nano_usd),0)::text AS usage_nano_usd, " +
    "COALESCE(SUM(reserved_nano_usd) FILTER (WHERE usage_nano_usd IS NULL),0)::text AS unmetered_reserve_nano_usd " +
    "FROM taskroute_planner_calls WHERE started_at >= $1 AND started_at < $2 GROUP BY provider,model,outcome ORDER BY provider,model,outcome",
    [from, to],
  );
  return { currency: "USD", unit: "nano-USD", groups: rows,
    note: "Covers all recorded planning calls in the period, including requests that produced no order. Metered costs use reported token usage and configured list rates. The unmetered reserve is a budget estimate, not a bill or a test HBAR debit." };
}
