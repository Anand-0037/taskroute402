import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { mixedLookupsMatch } from "../lib/mixed-work";
import { readPlannerSpend } from "../server/planner/budget";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { fetchOrderEvidence, hasSubcontractSteps, summarizeDemoLedger, type Counterparty, type LedgerOrder, type LedgerSubcontract, type LedgerFailedRefund, type LedgerUnmatchedEvmTransfer } from "../server/demo-ledger";

const accountId = /^0\.0\.[1-9]\d*$/;
const orderId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const estimateCategories = ["inference", "hosting", "support"] as const;

function utc(value?: string) {
  if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) {
    throw Error("Use UTC timestamps for --from and --to (for example, 2026-12-04T18:00:00Z).");
  }
  const date = new Date(value);
  const normalized = value.includes(".") ? value : value.slice(0, -1) + ".000Z";
  if (Number.isNaN(date.getTime()) || date.toISOString() !== normalized) {
    throw Error("The report period contains an invalid UTC timestamp.");
  }
  return date;
}

async function readList(file: string | undefined, label: string): Promise<unknown[]> {
  if (!file) return [];
  try {
    const input = JSON.parse(await readFile(file, "utf8"));
    if (Array.isArray(input)) return input;
  } catch {
    // Private file content does not belong in console errors.
  }
  throw Error(label + " must be a readable JSON array.");
}

async function readCounterparties(file?: string) {
  const rows = new Map<string, Counterparty>();
  for (const item of await readList(file, "Counterparty evidence")) {
    const entry = item as { orderId?: unknown; classification?: unknown; evidence?: unknown } | null;
    if (!entry || typeof entry.orderId !== "string" || !orderId.test(entry.orderId) || rows.has(entry.orderId) ||
        (entry.classification !== "builder-controlled" && entry.classification !== "independent-attested") ||
        typeof entry.evidence !== "string" || !entry.evidence.trim()) {
      throw Error("Each counterparty record needs a unique orderId, classification, and private evidence note.");
    }
    rows.set(entry.orderId, entry.classification);
  }
  return rows;
}

async function readBuilderAccounts(file?: string) {
  const accounts = new Set<string>();
  for (const entry of await readList(file, "Builder account list")) {
    if (typeof entry !== "string" || !accountId.test(entry)) {
      throw Error("Builder account entries must be numeric Hedera account IDs.");
    }
    accounts.add(entry);
  }
  return accounts;
}

async function readEstimates(file?: string) {
  const totals = new Map<string, bigint>();
  for (const item of await readList(file, "Expense estimates")) {
    const entry = item as { category?: typeof estimateCategories[number]; microUsd?: unknown; basis?: unknown } | null;
    if (!entry?.category || !estimateCategories.includes(entry.category) || typeof entry.microUsd !== "string" ||
        !/^\d{1,15}$/.test(entry.microUsd) || typeof entry.basis !== "string" || !entry.basis.trim()) {
      throw Error("Each estimate needs a supported category, decimal-string microUsd amount, and private basis note.");
    }
    totals.set(entry.category, BigInt(entry.microUsd) + (totals.get(entry.category) ?? 0n));
  }
  return Object.fromEntries(estimateCategories.map(category => [category, totals.get(category)?.toString() ?? null]));
}

async function readPages<Row extends QueryResultRow>(
  client: PoolClient, selectPage: string, seller: string, cursorFor: (row: Row) => string,
) {
  const rows: Row[] = [];
  const pageSize = 250;
  let after: string | null = null;
  do {
    const page: Row[] = (await client.query<Row>(selectPage, [seller, after, pageSize])).rows;
    rows.push(...page);
    after = page.length === pageSize ? cursorFor(page[page.length - 1]) : null;
  } while (after);
  return rows;
}

async function connectForLedger(pool: Pool) {
  try {
    return await pool.connect();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const timedOut = error instanceof Error && [
      "Connection terminated due to connection timeout", "timeout exceeded when trying to connect",
    ].includes(error.message);
    if (!timedOut && code !== "ECONNRESET" && code !== "ETIMEDOUT") throw error;
    return pool.connect();
  }
}

type LedgerOrderRow = LedgerOrder & { mixed_lookup_plan?: unknown; mixed_lookup_delivery?: unknown };

async function readLedgerReferences(seller: string, from: Date, to: Date, selectedOrder?: string) {
  if (!process.env.DATABASE_URL) throw Error("DATABASE_URL is required for the operator ledger.");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1,
    connectionTimeoutMillis: 5_000, statement_timeout: 8_000, query_timeout: 10_000 });
  const orderQuery =
    "SELECT id,pair,status,amount,pay_to,buyer_account,payment_tx,settlement_verified," +
    "supplier_tx,supplier_intent,supplier_cost,COALESCE(to_jsonb(o)->>'supplier_provider','oracle7') AS supplier_provider," +
    "to_jsonb(o)->>'supplier_spend_atomic' AS supplier_spend_atomic,refund_tx,refund_amount,refund_fee,updated_at," +
    "(to_jsonb(o)->>'delivered_at')::timestamptz AS delivered_at," +
    "(to_jsonb(o)->>'deadline_at')::timestamptz AS deadline_at,to_jsonb(o)->>'subcontract_kind' AS subcontract_kind, " +
    "(jsonb_typeof(to_jsonb(o)->'result')='object' AND to_jsonb(o)->'result'->>'kind' IN ('text','svg','image') " +
    "AND jsonb_typeof(to_jsonb(o)->'result'->'content')='string' " +
    "AND (to_jsonb(o)->'result'->>'content') ~ '[^[:space:]]') IS TRUE AS has_delivery_result, " +
    "to_jsonb(o)->'market_plan'->'conditionalVerification' AS conditional_policy, " +
    "to_jsonb(o)->'conditional_decision' AS conditional_decision, to_jsonb(o)->'result'->>'conditionalOutcome' AS conditional_outcome, " +
    "to_jsonb(o)->'result'->'confirmation' AS conditional_confirmation, to_jsonb(o)->>'supplier_budget' AS supplier_budget, " +
    "CASE WHEN to_jsonb(o)->>'subcontract_kind'='mixed_work' AND status='delivered' " +
    "THEN to_jsonb(o)->'mixed_lookups' END AS mixed_lookup_plan, " +
    "CASE WHEN to_jsonb(o)->>'subcontract_kind'='mixed_work' AND status='delivered' " +
    "AND to_jsonb(o)->'result'->'lookupResults'=to_jsonb(o)->'mixed_lookup_results' " +
    "THEN to_jsonb(o)->'result'->'lookupResults' END AS mixed_lookup_delivery " +
    "FROM taskroute_orders o WHERE pay_to=$1 AND (payment_tx IS NOT NULL OR supplier_tx IS NOT NULL OR refund_tx IS NOT NULL)";
  const unmatchedQuery =
    "SELECT order_id,transaction_id,seller,buyer,amount,consensus_at,recorded_at," +
    "to_jsonb(u)->>'refund_tx' AS refund_tx,to_jsonb(u)->>'refund_fee' AS refund_fee " +
    "FROM taskroute_evm_unmatched u WHERE seller=$1";
  try {
    const client = await connectForLedger(pool);
    try {
      // The order and any linked unmatched deposits must come from the same read-only snapshot.
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const savedOrders = selectedOrder
        ? (await client.query<LedgerOrderRow>(orderQuery + " AND id=$2::uuid", [seller, selectedOrder])).rows
        : await readPages<LedgerOrderRow>(client, orderQuery + " AND ($2::uuid IS NULL OR id > $2::uuid) ORDER BY id LIMIT $3",
          seller, order => order.id);
      // Retain only the fulfillment decision after checking private lookup contents against the saved plan.
      const orders: LedgerOrder[] = savedOrders.map(({ mixed_lookup_plan, mixed_lookup_delivery, ...order }) => ({
        ...order,
        ...(order.subcontract_kind === "mixed_work" && {
          has_mixed_lookup_results: mixedLookupsMatch(mixed_lookup_plan, mixed_lookup_delivery),
        }),
      }));
      const { rows: [schema] } = await client.query<{ present: boolean; subcontractRows: boolean; attempts: boolean; archivedRefunds: boolean }>(
        "SELECT to_regclass('taskroute_evm_unmatched') IS NOT NULL AS present, " +
        "to_regclass('taskroute_subcontracts') IS NOT NULL AS \"subcontractRows\", " +
        "to_regclass('taskroute_supplier_attempts') IS NOT NULL AS attempts, " +
        "to_regclass('taskroute_failed_refunds') IS NOT NULL AS \"archivedRefunds\"",
      );
      const mixedScoutbook = orders.filter(order => order.subcontract_kind === "mixed_work" &&
        order.supplier_provider === "scoutbook" && order.pair === "SCOUTBOOK" && order.status === "delivered");
      if (schema.attempts && mixedScoutbook.length > 0) {
        const byId = new Map(mixedScoutbook.map(order => [order.id, order]));
        for (let index = 0; index < mixedScoutbook.length; index += 250) {
          const ids = mixedScoutbook.slice(index, index + 250).map(order => order.id);
          const { rows } = await client.query<{ id: string }>(
            "SELECT o.id FROM taskroute_orders o JOIN taskroute_supplier_attempts a " +
            "ON a.order_id=o.id AND a.transaction_id=o.supplier_tx " +
            "WHERE o.id=ANY($1::uuid[]) AND a.provider='scoutbook' AND a.status='confirmed' " +
            "AND a.budgeted_tinybars::text=o.supplier_cost::text AND to_jsonb(a)->'validated_result'=to_jsonb(o)->'result' " +
            "AND to_jsonb(o)->'result'->>'kind'='text' " +
            "AND split_part(to_jsonb(o)->'result'->>'content',chr(10),1)='Open crypto contests and bounties'", [ids],
          );
          for (const { id } of rows) byId.get(id)!.has_mixed_scoutbook_result = true;
        }
      }
      if (schema.subcontractRows && schema.attempts) {
        const composite = orders.filter(order => hasSubcontractSteps(order.subcontract_kind));
        const byId = new Map(composite.map(order => [order.id, order]));
        for (let index = 0; index < composite.length; index += 250) {
          const ids = composite.slice(index, index + 250).map(order => order.id);
          const { rows } = await client.query<LedgerSubcontract>(
            "SELECT s.order_id,s.position,s.budget_tinybars,s.transaction_id,a.provider," +
            "to_jsonb(s)->>'provider' AS planned_provider,to_jsonb(s)->>'input_source' AS input_source," +
            "a.budgeted_tinybars AS attempted_tinybars,a.status," +
            "(CASE WHEN to_jsonb(o)->>'subcontract_kind' IN ('composed_work','composed_scoutbook','composed_independent_scoutbook') THEN " +
            "to_jsonb(a)->'validated_result'->>'kind'='text' AND jsonb_typeof(to_jsonb(a)->'validated_result'->'content')='string' " +
            "AND (to_jsonb(a)->'validated_result'->>'content') ~ '[^[:space:]]' " +
            "AND (to_jsonb(o)->>'subcontract_kind' NOT IN ('composed_scoutbook','composed_independent_scoutbook') OR " +
            "to_jsonb(s)->>'provider' IS DISTINCT FROM 'scoutbook' OR o.status<>'delivered' OR " +
            "to_jsonb(o)->'result'->'scoutbookSourceText'=to_jsonb(a)->'validated_result'->'content') " +
            "ELSE jsonb_typeof(to_jsonb(a)->'validated_result')='object' END) IS TRUE AS has_validated_result " +
            "FROM taskroute_subcontracts s JOIN taskroute_orders o ON o.id=s.order_id LEFT JOIN taskroute_supplier_attempts a " +
            "ON a.transaction_id=s.transaction_id AND a.order_id=s.order_id " +
            "WHERE s.order_id=ANY($1::uuid[]) ORDER BY s.order_id,s.position", [ids],
          );
          for (const step of rows) (byId.get(step.order_id)!.subcontracts ??= []).push(step);
        }
      }
      if (schema.archivedRefunds) {
        const byId = new Map(orders.map(order => [order.id, order]));
        for (let index = 0; index < orders.length; index += 250) {
          const ids = orders.slice(index, index + 250).map(order => order.id);
          const { rows } = await client.query<LedgerFailedRefund>(
            "SELECT order_id,transaction_id,fee,consensus_at,failure_code,replacement_tx FROM taskroute_failed_refunds " +
            "WHERE order_id=ANY($1::uuid[]) ORDER BY order_id,consensus_at,transaction_id", [ids],
          );
          for (const archive of rows) (byId.get(archive.order_id)!.failedRefunds ??= []).push(archive);
        }
      }
      let unmatched: LedgerUnmatchedEvmTransfer[] = [];
      if (schema.present) {
        unmatched = selectedOrder
          ? (await client.query<LedgerUnmatchedEvmTransfer>(
            unmatchedQuery + " AND order_id=$2::uuid ORDER BY transaction_id", [seller, selectedOrder],
          )).rows
          : await readPages<LedgerUnmatchedEvmTransfer>(client,
            unmatchedQuery + " AND ($2::text IS NULL OR transaction_id > $2::text) ORDER BY transaction_id LIMIT $3",
            seller, transfer => transfer.transaction_id);
      }
      const plannerSpend = await readPlannerSpend(client, from, to);
      await client.query("COMMIT");
      return { orders, unmatched, plannerSpend };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch {
    throw Error("Could not read the order ledger. Check the database connection and installed order schema.");
  } finally {
    await pool.end();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    from: { type: "string" }, to: { type: "string" }, seller: { type: "string" },
    counterparties: { type: "string" }, estimates: { type: "string" }, "builder-accounts": { type: "string" },
    order: { type: "string" }, "require-independent": { type: "boolean" }, "require-independent-order": { type: "string" },
  } });
  const from = utc(values.from);
  const to = utc(values.to);
  const asOf = new Date();
  if (from >= to || to > asOf) throw Error("The period must start before its end and end at or before the current time.");
  const seller = values.seller ?? process.env.HEDERA_SELLER_ACCOUNT_ID ?? "";
  if (!accountId.test(seller)) throw Error("Specify the seller's numeric testnet account with --seller.");
  const requiredOrder = values["require-independent-order"]?.toLowerCase();
  const selectedOrder = values.order?.toLowerCase() ?? requiredOrder;
  if (selectedOrder !== undefined && !orderId.test(selectedOrder)) {
    throw Error("Specify a valid UUID with --order or --require-independent-order.");
  }
  if (requiredOrder !== undefined && requiredOrder !== selectedOrder) {
    throw Error("The --order and --require-independent-order values must match.");
  }
  const [counterparties, estimates, { orders, unmatched, plannerSpend }, builderAccounts] = await Promise.all([
    readCounterparties(values.counterparties), readEstimates(values.estimates), readLedgerReferences(seller, from, to, selectedOrder),
    readBuilderAccounts(values["builder-accounts"]),
  ]);
  if (selectedOrder && orders.length === 0 && unmatched.length === 0) throw Error("The requested order has no recorded transfer for this seller.");
  if (!selectedOrder) {
    const recordedOrders = new Set([...orders.map(order => order.id), ...unmatched.map(transfer => transfer.order_id)]);
    if ([...counterparties.keys()].some(id => !recordedOrders.has(id))) {
      throw Error("A counterparty record does not match a recorded order for this seller.");
    }
  }
  const report = summarizeDemoLedger(orders, await fetchOrderEvidence(orders, to, unmatched), from, to,
    counterparties, builderAccounts, unmatched);
  console.log(JSON.stringify({
    ...report, seller, ...(selectedOrder && { selectedOrder }), ordersReadAt: asOf.toISOString(),
    plannerSpend,
    offChainEstimates: {
      unit: "micro-USD", estimates, note: "Null means not supplied. Values are operator estimates for the full report period, even when filtering to one order. They are separate from test HBAR movements.",
    },
  }, null, 2));
  if (requiredOrder && !report.independentTestnetWork.reconciledOrderIds.includes(requiredOrder)) {
    console.error("The requested order has no qualifying independent delivery with the buyer payment and all required supplier purchases reconciled in this window.");
    process.exitCode = 1;
  } else if (values["require-independent"] && !report.independentTestnetWork.reconciledOrderIds.length) {
    console.error("No independent-attested delivered order has a reconciled buyer payment and supplier purchase in this window.");
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Demo ledger export failed.");
  process.exitCode = 1;
});
