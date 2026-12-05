import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Pool } from "pg";
import { fetchOrderEvidence, summarizeDemoLedger, type Counterparty, type LedgerOrder } from "../server/demo-ledger";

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

async function readOrders(seller: string) {
  if (!process.env.DATABASE_URL) throw Error("DATABASE_URL is required for the operator ledger.");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000 });
  try {
    // This export deliberately bypasses automatic schema initialization and all worker mutations.
    const { rows } = await pool.query<LedgerOrder>(
      "SELECT id,pair,status,amount,pay_to,buyer_account,payment_tx,settlement_verified," +
      "supplier_tx,supplier_intent,supplier_cost,COALESCE(to_jsonb(o)->>'supplier_provider','oracle7') AS supplier_provider," +
      "to_jsonb(o)->>'supplier_spend_atomic' AS supplier_spend_atomic,refund_tx,refund_amount,refund_fee,updated_at " +
      "FROM taskroute_orders o WHERE pay_to=$1 AND (payment_tx IS NOT NULL OR supplier_tx IS NOT NULL OR refund_tx IS NOT NULL) " +
      "ORDER BY updated_at,id LIMIT 1001", [seller],
    );
    if (rows.length > 1000) throw Error("The demo ledger supports at most 1,000 recorded orders per seller.");
    return rows;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("The demo ledger supports")) throw error;
    throw Error("Could not read the order ledger. Check the database connection and installed order schema.");
  } finally {
    await pool.end();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    from: { type: "string" }, to: { type: "string" }, seller: { type: "string" },
    counterparties: { type: "string" }, estimates: { type: "string" }, "require-independent": { type: "boolean" },
  } });
  const from = utc(values.from);
  const to = utc(values.to);
  const asOf = new Date();
  if (from >= to || to > asOf) throw Error("The period must start before its end and end at or before the current time.");
  const seller = values.seller ?? process.env.HEDERA_SELLER_ACCOUNT_ID ?? "";
  if (!accountId.test(seller)) throw Error("Specify the seller's numeric testnet account with --seller.");
  const [counterparties, estimates, orders] = await Promise.all([
    readCounterparties(values.counterparties), readEstimates(values.estimates), readOrders(seller),
  ]);
  if ([...counterparties.keys()].some(id => !orders.some(order => order.id === id))) {
    throw Error("A counterparty record does not match a recorded order for this seller.");
  }
  const report = summarizeDemoLedger(orders, await fetchOrderEvidence(orders, to), from, to, counterparties);
  console.log(JSON.stringify({
    ...report, seller, ordersReadAt: asOf.toISOString(),
    offChainEstimates: {
      unit: "micro-USD", estimates, note: "Null means not supplied. Values are operator estimates for the report period and are not deducted from test HBAR movements.",
    },
  }, null, 2));
  if (values["require-independent"] && !report.independentTestnetWork.reconciledOrderIds.length) {
    console.error("No independent-attested delivered order has a reconciled buyer payment and supplier purchase in this window.");
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Demo ledger export failed.");
  process.exitCode = 1;
});
