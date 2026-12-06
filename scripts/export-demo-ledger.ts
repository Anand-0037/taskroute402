import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { fetchOrderEvidence, summarizeDemoLedger, type Counterparty, type LedgerOrder, type LedgerSubcontract, type LedgerFailedRefund, type LedgerUnmatchedEvmTransfer } from "../server/demo-ledger";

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

async function readLedgerReferences(seller: string, selectedOrder?: string) {
  if (!process.env.DATABASE_URL) throw Error("DATABASE_URL is required for the operator ledger.");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000 });
  const orderQuery =
    "SELECT id,pair,status,amount,pay_to,buyer_account,payment_tx,settlement_verified," +
    "supplier_tx,supplier_intent,supplier_cost,COALESCE(to_jsonb(o)->>'supplier_provider','oracle7') AS supplier_provider," +
    "to_jsonb(o)->>'supplier_spend_atomic' AS supplier_spend_atomic,refund_tx,refund_amount,refund_fee,updated_at," +
    "(to_jsonb(o)->>'delivered_at')::timestamptz AS delivered_at,to_jsonb(o)->>'subcontract_kind' AS subcontract_kind, " +
    "to_jsonb(o)->'market_plan'->'conditionalVerification' AS conditional_policy, " +
    "to_jsonb(o)->'conditional_decision' AS conditional_decision, to_jsonb(o)->'result'->>'conditionalOutcome' AS conditional_outcome, " +
    "to_jsonb(o)->'result'->'confirmation' AS conditional_confirmation, to_jsonb(o)->>'supplier_budget' AS supplier_budget " +
    "FROM taskroute_orders o WHERE pay_to=$1 AND (payment_tx IS NOT NULL OR supplier_tx IS NOT NULL OR refund_tx IS NOT NULL)";
  const unmatchedQuery =
    "SELECT order_id,transaction_id,seller,buyer,amount,consensus_at,recorded_at," +
    "to_jsonb(u)->>'refund_tx' AS refund_tx,to_jsonb(u)->>'refund_fee' AS refund_fee " +
    "FROM taskroute_evm_unmatched u WHERE seller=$1";
  try {
    const client = await pool.connect();
    try {
      // The order and any linked unmatched deposits must come from the same read-only snapshot.
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const orders = selectedOrder
        ? (await client.query<LedgerOrder>(orderQuery + " AND id=$2::uuid", [seller, selectedOrder])).rows
        : await readPages<LedgerOrder>(client, orderQuery + " AND ($2::uuid IS NULL OR id > $2::uuid) ORDER BY id LIMIT $3",
          seller, order => order.id);
      const { rows: [schema] } = await client.query<{ present: boolean; subcontracts: boolean; archivedRefunds: boolean }>(
        "SELECT to_regclass('taskroute_evm_unmatched') IS NOT NULL AS present, " +
        "(to_regclass('taskroute_subcontracts') IS NOT NULL AND to_regclass('taskroute_supplier_attempts') IS NOT NULL) AS subcontracts, " +
        "to_regclass('taskroute_failed_refunds') IS NOT NULL AS \"archivedRefunds\"",
      );
      if (schema.subcontracts) {
        const composite = orders.filter(order => order.subcontract_kind === "market_brief");
        const byId = new Map(composite.map(order => [order.id, order]));
        for (let index = 0; index < composite.length; index += 250) {
          const ids = composite.slice(index, index + 250).map(order => order.id);
          const { rows } = await client.query<LedgerSubcontract>(
            "SELECT s.order_id,s.position,s.budget_tinybars,s.transaction_id,a.provider," +
            "a.budgeted_tinybars AS attempted_tinybars,a.status," +
            "(jsonb_typeof(to_jsonb(a)->'validated_result')='object') IS TRUE AS has_validated_result " +
            "FROM taskroute_subcontracts s LEFT JOIN taskroute_supplier_attempts a " +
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
      await client.query("COMMIT");
      return { orders, unmatched };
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
  const [counterparties, estimates, { orders, unmatched }, builderAccounts] = await Promise.all([
    readCounterparties(values.counterparties), readEstimates(values.estimates), readLedgerReferences(seller, selectedOrder),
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
