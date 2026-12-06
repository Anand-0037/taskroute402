import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { orderDatabasePool } from "./orders";

let tableReady: Promise<unknown> | undefined;

function discoveryCaller(request: Request, secret: string) {
  // Only the Vercel-managed ingress header identifies a paid caller.
  if (process.env.VERCEL !== "1") return null;
  const address = request.headers.get("x-vercel-forwarded-for") ?? "";
  const version = isIP(address);
  if (!version) return null;
  let source = address;
  if (version === 6) {
    // Group an IPv6 client by /64. Canonicalize first so compressed forms share a quota.
    const hostname = URL.parse("http://[" + address + "]/")?.hostname;
    if (!hostname) return null;
    const normalized = hostname.slice(1, -1);
    const [left, right] = normalized.split("::");
    const head = left ? left.split(":") : [];
    const tail = right ? right.split(":") : [];
    const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail];
    if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
      const high = Number.parseInt(groups[6], 16);
      const low = Number.parseInt(groups[7], 16);
      source = [high >> 8, high & 255, low >> 8, low & 255].join(".");
    } else source = groups.slice(0, 4).join(":");
  }
  return createHmac("sha256", secret).update("taskroute-discovery:" + source).digest("hex");
}

// A quota entry allows at most one paid intent call and one paid web search.
export async function admitExternalDiscovery(request: Request) {
  const limit = Number(process.env.TASKROUTE_DISCOVERY_EXTERNAL_PER_DAY ?? "0");
  const secret = process.env.ORDER_ACCESS_SECRET;
  if (!process.env.DATABASE_URL || !secret || secret.length < 32 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
      !((process.env.TASKROUTE_DISCOVERY_LLM_API_KEY && process.env.TASKROUTE_DISCOVERY_LLM_MODEL) ||
        process.env.TASKROUTE_FIRECRAWL_API_KEY)) return false;
  const caller = discoveryCaller(request, secret);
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
