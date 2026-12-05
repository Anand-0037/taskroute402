import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Pool } from "pg";

export type OrderStatus = "quoted" | "settling" | "paid" | "fulfilling" | "delivered" | "needs_review" | "refund_pending" | "refunded";
export type Delivery = { kind: "text" | "svg" | "image"; content: string };

export type StoredOrder = {
  id: string;
  task: string;
  pair: string;
  amount: string;
  supplier_budget: string;
  deadline_at: Date;
  expires_at: Date;
  pay_to: string;
  fee_payer: string;
  status: OrderStatus;
  buyer_account: string | null;
  payment_tx: string | null;
  payment_fingerprint: string | null;
  settlement_verified: boolean;
  supplier_tx: string | null;
  supplier_intent: string;
  supplier_cost: string;
  refund_tx: string | null;
  refund_amount: string;
  refund_fee: string;
  result: Delivery | null;
  failure: string | null;
  updated_at: Date;
};

const schema = `
  CREATE TABLE IF NOT EXISTS taskroute_orders (
    id uuid PRIMARY KEY,
    task text NOT NULL,
    pair text NOT NULL,
    amount bigint NOT NULL CHECK (amount > 0),
    supplier_budget bigint NOT NULL CHECK (supplier_budget > 0),
    pay_to text NOT NULL,
    fee_payer text NOT NULL,
    expires_at timestamptz NOT NULL,
    deadline_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'quoted',
    buyer_account text,
    payment_tx text UNIQUE,
    settlement_verified boolean NOT NULL DEFAULT false,
    supplier_tx text UNIQUE,
    supplier_intent bigint NOT NULL DEFAULT 0,
    supplier_cost bigint NOT NULL DEFAULT 0,
    refund_tx text UNIQUE,
    refund_amount bigint NOT NULL DEFAULT 0,
    result jsonb,
    failure text,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS payment_fingerprint text;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS refund_fee bigint NOT NULL DEFAULT 0;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS supplier_failed boolean NOT NULL DEFAULT false;
  CREATE INDEX IF NOT EXISTS taskroute_queue_idx ON taskroute_orders(status, updated_at);
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS payment_checked_at timestamptz;
  CREATE INDEX IF NOT EXISTS taskroute_buyer_reconciliation_idx ON taskroute_orders(pay_to, payment_checked_at, updated_at)
    WHERE NOT settlement_verified AND status IN ('settling','needs_review') AND payment_tx IS NOT NULL;
`;

let pool: Pool | undefined;
let ready: Promise<void> | undefined;

async function database() {
  if (!process.env.DATABASE_URL) throw Error("Order database is unavailable.");
  pool ??= new Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 3000 });
  ready ??= (async () => {
    const client = await pool!.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(402044)");
      await client.query(schema);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  })().catch((error: unknown) => {
    ready = undefined;
    throw error;
  });
  await ready;
  return pool;
}

export function checkoutConfigured() {
  return !!process.env.DATABASE_URL && /^0\.0\.\d+$/.test(process.env.HEDERA_SELLER_ACCOUNT_ID ?? "") &&
    (process.env.ORDER_ACCESS_SECRET?.length ?? 0) >= 32;
}

export async function issueQuote(args: {
  task: string; pair: string; amount: string; supplierBudget: string; payTo: string;
  feePayer: string; deadlineAt: Date; expiresAt: Date;
}) {
  const db = await database();
  const id = randomUUID();
  const result = await db.query<StoredOrder>(
    `INSERT INTO taskroute_orders (id,task,pair,amount,supplier_budget,pay_to,fee_payer,deadline_at,expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [id, args.task, args.pair, args.amount, args.supplierBudget, args.payTo, args.feePayer, args.deadlineAt, args.expiresAt],
  );
  return result.rows[0];
}

export async function findOrder(id: string) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) return null;
  const result = await (await database()).query<StoredOrder>("SELECT * FROM taskroute_orders WHERE id=$1", [id]);
  return result.rows[0] ?? null;
}

export async function claimPayment(id: string, buyer: string, transaction: string, fingerprint: string) {
  try {
    const result = await (await database()).query<StoredOrder>(
      `UPDATE taskroute_orders SET status='settling',buyer_account=$2,payment_tx=$3,payment_fingerprint=$4,updated_at=now()
       WHERE id=$1 AND status='quoted' AND expires_at>now() RETURNING *`, [id, buyer, transaction, fingerprint],
    );
    return result.rows[0] ?? null;
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return null;
    throw error;
  }
}

export async function confirmPayment(id: string, transaction: string) {
  const result = await (await database()).query<StoredOrder>(
    `UPDATE taskroute_orders SET status='paid',settlement_verified=true,failure=NULL,updated_at=now()
     WHERE id=$1 AND payment_tx=$2 AND NOT settlement_verified AND status IN ('settling','needs_review') RETURNING *`, [id, transaction],
  );
  return result.rows[0] ?? findOrder(id);
}

export async function failPayment(id: string, transaction: string, reason: string) {
  await (await database()).query(
    `UPDATE taskroute_orders SET status='needs_review',failure=$3,updated_at=now()
     WHERE id=$1 AND payment_tx=$2 AND status='settling'`, [id, transaction, reason],
  );
}

export function accessToken(order: StoredOrder) {
  const secret = process.env.ORDER_ACCESS_SECRET;
  if (!secret || secret.length < 32 || !order.payment_tx || !order.buyer_account) return "";
  return createHmac("sha256", secret).update([order.id, order.buyer_account, order.payment_tx].join("|")).digest("base64url");
}

export function checkAccessToken(order: StoredOrder, bearer: string | null) {
  const token = accessToken(order);
  if (!token || !bearer?.startsWith("Bearer ")) return false;
  const candidate = Buffer.from(bearer.slice(7), "utf8");
  const expected = Buffer.from(token, "utf8");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export async function claimBuyerReconciliation(seller: string) {
  const result = await (await database()).query<StoredOrder>(
    `UPDATE taskroute_orders SET payment_checked_at=now()
     WHERE id=(
       SELECT id FROM taskroute_orders WHERE pay_to=$1 AND NOT settlement_verified
         AND status IN ('settling','needs_review') AND payment_tx IS NOT NULL AND buyer_account IS NOT NULL
         AND (payment_checked_at IS NULL OR payment_checked_at < now()-interval '30 seconds')
       ORDER BY payment_checked_at ASC NULLS FIRST, updated_at, id
       FOR UPDATE SKIP LOCKED LIMIT 1
     ) RETURNING *`, [seller],
  );
  return result.rows[0] ?? null;
}

export async function claimPaidOrder(seller: string) {
  const result = await (await database()).query<StoredOrder>(
    `UPDATE taskroute_orders SET status='fulfilling',updated_at=now()
     WHERE id=(SELECT id FROM taskroute_orders WHERE status='paid' AND settlement_verified AND pay_to=$1
               ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [seller],
  );
  const order = result.rows[0];
  if (!order) return null;
  if (order.deadline_at <= new Date()) {
    await holdSupplierAttempt(order.id, "The delivery deadline expired before the supplier call.");
    return null;
  }
  return { id: order.id, task: order.task, supplierChoice: order.pair, supplierBudget: order.supplier_budget,
    supplierTransaction: order.supplier_tx ?? undefined };
}

export async function beginSupplierAttempt(id: string, txId: string, amount: string) {
  const result = await (await database()).query(
    `UPDATE taskroute_orders SET supplier_tx=$2,supplier_intent=$3,updated_at=now()
     WHERE id=$1 AND status='fulfilling' AND supplier_tx IS NULL AND deadline_at>now()
       AND $3::bigint>0 AND $3::bigint<=supplier_budget`, [id, txId, amount],
  );
  return result.rowCount === 1;
}

export async function finishSupplierAttempt(id: string, result: Delivery, transaction: string) {
  await (await database()).query(
    `UPDATE taskroute_orders
     SET status=CASE WHEN deadline_at>now() THEN 'delivered' ELSE 'needs_review' END,
       supplier_cost=supplier_intent,
       result=CASE WHEN deadline_at>now() THEN $3::jsonb ELSE NULL END,
       failure=CASE WHEN deadline_at<=now() THEN 'The delivery deadline passed. The order will be reviewed for a refund.' END,
       updated_at=now()
     WHERE id=$1 AND supplier_tx=$2 AND status='fulfilling'`, [id, transaction, JSON.stringify(result)],
  );
}

export async function holdSupplierAttempt(id: string, reason: string, paid = false) {
  await (await database()).query(
    `UPDATE taskroute_orders SET status='needs_review',failure=$2,updated_at=now(),
       supplier_cost=CASE WHEN $3::boolean THEN supplier_intent ELSE supplier_cost END
     WHERE id=$1 AND status='fulfilling'`, [id, reason, paid],
  );
}

export function buyerOrderView(order: StoredOrder) {
  return {
    id: order.id,
    status: order.status,
    result: order.result ?? undefined,
    failure: order.failure ?? undefined,
    transaction: order.settlement_verified ? order.payment_tx : undefined,
    supplierTransaction: BigInt(order.supplier_cost) > 0n ? order.supplier_tx : undefined,
    refundTransaction: order.status === "refunded" ? order.refund_tx : undefined,
    amountPaid: order.settlement_verified ? order.amount : undefined,
    amountRefunded: order.status === "refunded" ? order.refund_amount : undefined,
  };
}

export function orderView(order: StoredOrder) {
  const income = order.status === "delivered" ? BigInt(order.amount) : 0n;
  const cost = BigInt(order.supplier_cost) + BigInt(order.refund_fee);
  return {
    ...buyerOrderView(order),
    ledger: {
      unit: "tinybars",
      income: income.toString(),
      cost: cost.toString(),
      contribution: (income - cost).toString(),
      pendingBuyerPayment: order.settlement_verified && order.status !== "delivered" && order.status !== "refunded" ? order.amount : "0",
      refunded: order.refund_amount,
      refundFee: order.refund_fee,
    },
  };
}

// Lease expiry never clears a recorded payment intent or makes it payable again.
export async function recoverStaleFulfillment(seller: string) {
  await (await database()).query(
    `UPDATE taskroute_orders SET status='needs_review',failure=
       'Fulfillment stopped before delivery. Recorded supplier payments require reconciliation.',
       updated_at=now()
     WHERE pay_to=$1 AND status='fulfilling' AND settlement_verified
       AND updated_at<now()-interval '2 minutes'`, [seller],
  );
}

type RefundCandidate = {
  id: string;
  buyer_account: string;
  amount: string;
  refund_tx: string | null;
};

export async function claimRefundOrder(seller: string) {
  const result = await (await database()).query<RefundCandidate>(
    `UPDATE taskroute_orders SET status='refund_pending',updated_at=now()
     WHERE id=(SELECT id FROM taskroute_orders
       WHERE pay_to=$1 AND settlement_verified AND payment_tx IS NOT NULL
         AND buyer_account ~ '^0[.]0[.][1-9][0-9]*$' AND buyer_account<>pay_to
         AND buyer_account<>fee_payer AND refund_tx IS NULL AND refund_amount=0
         AND (supplier_tx IS NULL OR supplier_failed OR (supplier_intent>0 AND supplier_cost=supplier_intent))
         AND ((status='needs_review' AND updated_at<now()-interval '3 seconds')
              OR (status='refund_pending' AND updated_at<now()-interval '2 minutes'))
       ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING id,buyer_account,amount,refund_tx`, [seller],
  );
  return result.rows[0] ?? null;
}

export async function beginRefundAttempt(id: string, seller: string, buyer: string, amount: string, transaction: string) {
  if (!transaction.startsWith(seller + "-")) return false;
  const result = await (await database()).query(
    `UPDATE taskroute_orders SET refund_tx=$5,updated_at=now()
     WHERE id=$1 AND pay_to=$2 AND buyer_account=$3 AND amount=$4::bigint
       AND status='refund_pending' AND settlement_verified AND refund_tx IS NULL
       AND (supplier_tx IS NULL OR supplier_failed OR (supplier_intent>0 AND supplier_cost=supplier_intent))`,
    [id, seller, buyer, amount, transaction],
  );
  return result.rowCount === 1;
}

export async function claimRefundRecovery(seller: string) {
  const result = await (await database()).query<RefundCandidate>(
    `UPDATE taskroute_orders SET updated_at=now()
     WHERE id=(SELECT id FROM taskroute_orders
       WHERE pay_to=$1 AND settlement_verified AND refund_tx IS NOT NULL
         AND refund_amount=0
         AND ((status='refund_pending' AND updated_at<now()-interval '8 seconds')
              OR (status='needs_review' AND updated_at<now()-interval '1 minute'))
       ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING id,buyer_account,amount,refund_tx`, [seller],
  );
  return result.rows[0] ?? null;
}

export async function finishRefundAttempt(id: string, seller: string, transaction: string, fee: string) {
  await (await database()).query(
    `UPDATE taskroute_orders SET status='refunded',refund_amount=amount,refund_fee=$4,updated_at=now()
     WHERE id=$1 AND pay_to=$2 AND refund_tx=$3 AND settlement_verified AND refund_amount=0
       AND status IN ('refund_pending','needs_review')`, [id, seller, transaction, fee],
  );
}

export async function holdRefundAttempt(id: string, seller: string, transaction: string | null, reason: string) {
  await (await database()).query(
    `UPDATE taskroute_orders SET status='needs_review',failure=$4,updated_at=now()
     WHERE id=$1 AND pay_to=$2 AND refund_tx IS NOT DISTINCT FROM $3::text
       AND settlement_verified AND refund_amount=0 AND status IN ('refund_pending','needs_review')`,
    [id, seller, transaction, reason],
  );
}

type UnreconciledSupplier = {
  id: string;
  supplier_tx: string;
  supplier_intent: string;
};

export async function claimSupplierReconciliationForRefund(seller: string) {
  const result = await (await database()).query<UnreconciledSupplier>(
    `UPDATE taskroute_orders SET updated_at=now()
     WHERE id=(SELECT id FROM taskroute_orders WHERE pay_to=$1 AND settlement_verified
       AND status='needs_review' AND refund_tx IS NULL AND supplier_tx IS NOT NULL
       AND supplier_intent>0 AND supplier_cost=0 AND NOT supplier_failed AND updated_at<now()-interval '20 seconds'
       ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING id,supplier_tx,supplier_intent`, [seller],
  );
  return result.rows[0] ?? null;
}

export async function recordReconciledSupplierDebit(id: string, seller: string, transaction: string) {
  await (await database()).query(
    `UPDATE taskroute_orders SET supplier_cost=supplier_intent,supplier_failed=false,updated_at=now()
     WHERE id=$1 AND pay_to=$2 AND supplier_tx=$3 AND supplier_intent>0
       AND status='needs_review' AND settlement_verified AND refund_tx IS NULL`, [id, seller, transaction],
  );
}

export async function recordReconciledSupplierFailure(id: string, seller: string, transaction: string) {
  await (await database()).query(
    `UPDATE taskroute_orders SET supplier_failed=true,updated_at=now()
     WHERE id=$1 AND pay_to=$2 AND supplier_tx=$3 AND supplier_intent>0 AND supplier_cost=0
       AND status='needs_review' AND settlement_verified AND refund_tx IS NULL`, [id, seller, transaction],
  );
}

export async function recordEvmPayment(id: string, buyer: string, transaction: string, fingerprint: string) {
  try {
    const result = await (await database()).query<StoredOrder>(
      `UPDATE taskroute_orders SET status='paid', settlement_verified=true, buyer_account=$2,
        payment_tx=$3, payment_fingerprint=$4, updated_at=now()
       WHERE id=$1 AND status='quoted' RETURNING *`, [id, buyer, transaction, fingerprint],
    );
    return result.rows[0] ?? findOrder(id);
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return null;
    throw error;
  }
}
