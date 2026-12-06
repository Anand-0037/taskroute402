import { randomUUID } from "node:crypto";
import { database } from "./orders";
import { publicCaller } from "./public-caller";
import { reportReadinessError } from "./readiness-observations";

const policies = {
  quote: { windowSeconds: 30, perCaller: 8, global: 48, concurrent: 20, leaseSeconds: 45 },
  readiness: { windowSeconds: 15, perCaller: 60, global: 240 },
  discovery: { windowSeconds: 30, perCaller: 12, global: 60 },
  planner: { windowSeconds: 60, perCaller: 4, global: 24 },
} as const;

type Scope = keyof typeof policies;
type Admission = { kind: "allowed"; release?: () => Promise<void> }
  | { kind: "limited"; retryAfter: number }
  | { kind: "unavailable" };

const local = new Map<Scope, { caller: string; until: number }[]>();

export function admissionResponse(admission: Exclude<Admission, { kind: "allowed" }>) {
  const limited = admission.kind === "limited";
  return Response.json({
    kind: "unavailable",
    message: limited ? "Too many requests. Try again shortly. You have not been charged."
      : "Request capacity could not be checked. Try again shortly. You have not been charged.",
  }, { status: limited ? 429 : 503, headers: {
    "Cache-Control": "no-store", "Retry-After": String(limited ? admission.retryAfter : 5),
  } });
}

export async function admitPublicRequest(scope: Scope, request: Request): Promise<Admission> {
  const policy = policies[scope];
  const secret = process.env.ORDER_ACCESS_SECRET;
  const caller = (secret && secret.length >= 32 && publicCaller(request, secret, scope)) || "unattributed";
  const limited = { kind: "limited", retryAfter: policy.windowSeconds } as const;

  // A database-less preview cannot take payments. Keep a bounded local allowance for free use.
  if (!process.env.DATABASE_URL) {
    const now = Date.now();
    const recent = (local.get(scope) ?? []).filter(entry => entry.until > now);
    if (recent.length >= policy.global || recent.filter(entry => entry.caller === caller).length >= policy.perCaller) return limited;
    recent.push({ caller, until: now + policy.windowSeconds * 1000 });
    local.set(scope, recent);
    return { kind: "allowed" };
  }

  try {
    const pool = await database();
    const client = await pool.connect();
    const id = randomUUID();
    const leaseSeconds = "leaseSeconds" in policy ? policy.leaseSeconds : null;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 402061)", [scope]);
      await client.query(
        "DELETE FROM taskroute_public_admission WHERE scope=$1 AND counted_until<=statement_timestamp() AND (active_until IS NULL OR active_until<=statement_timestamp())",
        [scope],
      );
      const result = await client.query(
        "INSERT INTO taskroute_public_admission (id, scope, caller, counted_until, active_until) " +
        "SELECT $1, $2, $3, statement_timestamp()+make_interval(secs=>$4), statement_timestamp()+make_interval(secs=>$5) " +
        "FROM taskroute_public_admission WHERE scope=$2 " +
        "HAVING count(*) FILTER (WHERE counted_until>statement_timestamp()) < $6 " +
        "AND count(*) FILTER (WHERE caller=$3 AND counted_until>statement_timestamp()) < $7 " +
        "AND ($8::integer IS NULL OR count(*) FILTER (WHERE active_until>statement_timestamp()) < $8)",
        [id, scope, caller, policy.windowSeconds, leaseSeconds, policy.global, policy.perCaller,
          "concurrent" in policy ? policy.concurrent : null]);
      await client.query("COMMIT");
      if (result.rowCount !== 1) return limited;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    return leaseSeconds === null ? { kind: "allowed" } : {
      kind: "allowed",
      release: async () => {
        // Release just the concurrent slot. The short rate allowance also counts failed probes.
        await pool.query("UPDATE taskroute_public_admission SET active_until=NULL WHERE id=$1", [id])
          .catch(() => undefined);
      },
    };
  } catch (error) {
    reportReadinessError("public-" + scope + "-admission", error);
    return { kind: "unavailable" };
  }
}
