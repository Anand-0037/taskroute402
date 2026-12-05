import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import type { MarketTaskPlan } from "./market-task";
import type { SupplierDecision } from "./supplier-routing";
import { mirrorPayment, network } from "./hedera-payments";
import { vouchBalance } from "./vouch";
import { canAffordOrder, maximumRefundFee, readSellerBalance, sellerJobCost } from "./treasury";

export type OrderStatus = "quoted" | "settling" | "paid" | "fulfilling" | "delivered" | "needs_review" | "refund_pending" | "refunded";
export type Delivery = { kind: "text" | "svg" | "image"; content: string };

export type StoredOrder = {
  id: string;
  task: string;
  pair: string;
  amount: string;
  supplier_budget: string;
  supplier_provider: "oracle7" | "vouch" | "rhizo";
  supplier_request_hash?: string | null;
  supplier_offer_atomic: string | null;
  supplier_spend_atomic: string | null;
  market_plan?: MarketTaskPlan | null;
  deadline_at: Date;
  expires_at: Date;
  pay_to: string;
  fee_payer: string;
  payment_network?: typeof network;
  quoted_operating_cost?: string | null;
  quoted_refund_loss?: string | null;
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
  CREATE TABLE IF NOT EXISTS taskroute_catalog_snapshots (
    network text PRIMARY KEY CHECK (network IN ('hedera:testnet', 'hedera:mainnet')),
    observed_at timestamptz NOT NULL,
    snapshot jsonb NOT NULL
  );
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
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS payment_network text NOT NULL DEFAULT 'hedera:testnet' CHECK (payment_network='hedera:testnet');
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS quoted_operating_cost bigint CHECK (quoted_operating_cost>=0);
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS quoted_refund_loss bigint CHECK (quoted_refund_loss>=0);
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS payment_fingerprint text;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS evm_buyer text;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS evm_intent_proof text;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS evm_prepared_at timestamptz;
  CREATE INDEX IF NOT EXISTS taskroute_evm_intents_idx ON taskroute_orders(pay_to, evm_prepared_at)
    WHERE evm_intent_proof IS NOT NULL;
  CREATE TABLE IF NOT EXISTS taskroute_evm_unmatched (
    transaction_id text PRIMARY KEY,
    evm_hash text UNIQUE NOT NULL,
    order_id uuid NOT NULL REFERENCES taskroute_orders(id),
    seller text NOT NULL,
    buyer text NOT NULL,
    amount bigint NOT NULL CHECK (amount > 0),
    consensus_at text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now()
  );
  ALTER TABLE taskroute_evm_unmatched ADD COLUMN IF NOT EXISTS payment_network text NOT NULL DEFAULT 'hedera:testnet' CHECK (payment_network='hedera:testnet');
  ALTER TABLE taskroute_evm_unmatched ADD COLUMN IF NOT EXISTS refund_tx text;
  ALTER TABLE taskroute_evm_unmatched ADD COLUMN IF NOT EXISTS refund_fee bigint;
  ALTER TABLE taskroute_evm_unmatched ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
  CREATE UNIQUE INDEX IF NOT EXISTS taskroute_evm_unmatched_refund_idx ON taskroute_evm_unmatched(refund_tx);
  CREATE INDEX IF NOT EXISTS taskroute_evm_unmatched_seller_idx ON taskroute_evm_unmatched(seller);
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS refund_fee bigint NOT NULL DEFAULT 0;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS supplier_failed boolean NOT NULL DEFAULT false;
  CREATE INDEX IF NOT EXISTS taskroute_queue_idx ON taskroute_orders(status, updated_at);
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS payment_checked_at timestamptz;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS treasury_hold_until timestamptz;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS treasury_method text;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS supplier_provider text NOT NULL DEFAULT 'oracle7';
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS supplier_offer_atomic bigint;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS supplier_spend_atomic bigint;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS market_plan jsonb;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS supplier_decision jsonb;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS supplier_request_hash text;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS supplier_probe_count integer NOT NULL DEFAULT 0;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS supplier_checked_at timestamptz;
  CREATE TABLE IF NOT EXISTS taskroute_supplier_attempts (
    transaction_id text PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES taskroute_orders(id) ON DELETE CASCADE,
    provider text NOT NULL,
    budgeted_tinybars bigint NOT NULL CHECK (budgeted_tinybars > 0),
    token_atomic bigint,
    status text NOT NULL CHECK (status IN ('pending', 'confirmed', 'failed', 'operator_review')),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  ALTER TABLE taskroute_supplier_attempts ADD COLUMN IF NOT EXISTS payment_network text NOT NULL DEFAULT 'hedera:testnet' CHECK (payment_network='hedera:testnet');
  CREATE INDEX IF NOT EXISTS taskroute_supplier_attempt_order_idx ON taskroute_supplier_attempts(order_id);
  CREATE INDEX IF NOT EXISTS taskroute_buyer_reconciliation_idx ON taskroute_orders(pay_to, payment_checked_at, updated_at)
    WHERE NOT settlement_verified AND status IN ('settling','needs_review') AND payment_tx IS NOT NULL;
`;

let pool: Pool | undefined;
let ready: Promise<void> | undefined;

export async function database() {
  if (!process.env.DATABASE_URL) throw Error("Order database is unavailable.");
  pool ??= new Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 3000, allowExitOnIdle: true });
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
  supplierProvider?: StoredOrder['supplier_provider']; supplierOfferAtomic?: string; marketPlan?: MarketTaskPlan;
  supplierDecision?: SupplierDecision; supplierRequestHash?: string;
  operatingCost?: string; refundLoss?: string;
}) {
  const db = await database();
  const id = randomUUID();
  const result = await db.query<StoredOrder>(
    `INSERT INTO taskroute_orders (id,task,pair,amount,supplier_budget,pay_to,fee_payer,deadline_at,expires_at,supplier_provider,supplier_offer_atomic,market_plan,supplier_decision,supplier_request_hash,quoted_operating_cost,quoted_refund_loss)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16) RETURNING *`,
    [id, args.task, args.pair, args.amount, args.supplierBudget, args.payTo, args.feePayer, args.deadlineAt, args.expiresAt,
      args.supplierProvider ?? 'oracle7', args.supplierOfferAtomic ?? null, args.marketPlan ? JSON.stringify(args.marketPlan) : null,
      args.supplierDecision ? JSON.stringify(args.supplierDecision) : null, args.supplierRequestHash ?? null,
      args.operatingCost ?? null, args.refundLoss ?? null],
  );
  return result.rows[0];
}

export async function findOrder(id: string) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) return null;
  const result = await (await database()).query<StoredOrder>("SELECT * FROM taskroute_orders WHERE id=$1", [id]);
  return result.rows[0] ?? null;
}

async function committedTreasury(db: Pool | PoolClient, seller: string, exclude: string | null) {
  const result = await db.query<{ committed: string }>(
    `SELECT COALESCE(SUM(amount - refund_amount + $3::bigint + GREATEST(quoted_operating_cost, $4::bigint) +
       CASE WHEN supplier_failed THEN 0 ELSE GREATEST(supplier_budget - supplier_cost, 0) END),0)
     + (SELECT COALESCE(SUM(amount + $3::bigint),0) FROM taskroute_evm_unmatched WHERE seller=$1 AND resolved_at IS NULL) AS committed
     FROM taskroute_orders WHERE pay_to=$1 AND id IS DISTINCT FROM $2::uuid
       AND (
         (status='quoted' AND treasury_hold_until>now())
         OR (status IN ('settling','paid','fulfilling','needs_review','refund_pending')
           AND (settlement_verified OR payment_tx IS NOT NULL))
       )`, [seller, exclude, maximumRefundFee.toString(), sellerJobCost().toString()],
  );
  return BigInt(result.rows[0].committed);
}

export async function recentRefundLosses(seller: string) {
  const { rows: [row] } = await (await database()).query<{ total_loss: string; settled_count: string }>(
    `SELECT COALESCE(SUM(supplier_cost + refund_fee) FILTER (WHERE status='refunded'),0)::text AS total_loss,
       COUNT(*)::text AS settled_count
     FROM (
       SELECT status, supplier_cost, refund_fee FROM taskroute_orders
       WHERE pay_to=$1 AND settlement_verified AND status IN ('delivered','refunded')
         AND updated_at >= now() - interval '30 days'
       ORDER BY updated_at DESC, id DESC LIMIT 30
     ) AS recent`, [seller],
  );
  return { totalLoss: BigInt(row.total_loss), settledCount: BigInt(row.settled_count) };
}

export async function treasuryCanQuote(seller: string, price: string, supplierBudget: string, operatingCost = sellerJobCost()) {
  const balance = await readSellerBalance(seller);
  const committed = await committedTreasury(await database(), seller, null);
  return canAffordOrder(balance, committed, price, supplierBudget, operatingCost);
}

async function canReserveVouch(client: PoolClient, order: StoredOrder) {
  if (!order.supplier_offer_atomic) return false;
  const balance = await vouchBalance(order.pay_to);
  const { rows: [row] } = await client.query<{ reserved: string }>(
    `SELECT COALESCE(SUM(supplier_offer_atomic),0)::text AS reserved FROM taskroute_orders
     WHERE pay_to=$1 AND id<>$2 AND supplier_provider='vouch'
       AND ((status='quoted' AND treasury_hold_until>now())
       OR (status IN ('settling','paid','fulfilling','needs_review','refund_pending') AND payment_tx IS NOT NULL))`,
    [order.pay_to, order.id],
  );
  return balance >= BigInt(row.reserved) + BigInt(order.supplier_offer_atomic);
}

type EvmIntent = { buyer: string; proof: string };

export async function reserveCheckout(order: StoredOrder, method: "native" | "evm", intent?: EvmIntent) {
  if (method === "evm" && !intent) return false;
  const db = await database();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["taskroute-treasury:" + order.pay_to]);
    if (intent) {
      const lease = await client.query(
        `SELECT 1 FROM taskroute_orders WHERE id=$1 AND status='quoted' AND treasury_method='evm'
         AND treasury_hold_until>now() AND evm_buyer=$2 AND evm_intent_proof=$3`, [order.id, intent.buyer, intent.proof],
      );
      if (lease.rowCount === 1) {
        await client.query("COMMIT");
        return true;
      }
      const { rows: [limits] } = await client.query<{ recent: number; buyer_recent: number; buyer_active: number }>(
        `SELECT COUNT(*) FILTER (WHERE evm_prepared_at>now()-interval '1 minute')::int AS recent,
                COUNT(*) FILTER (WHERE evm_buyer=$2)::int AS buyer_recent,
                COUNT(*) FILTER (WHERE evm_buyer=$2 AND status='quoted' AND treasury_hold_until>now())::int AS buyer_active
         FROM taskroute_orders WHERE pay_to=$1 AND evm_prepared_at>now()-interval '10 minutes'`, [order.pay_to, intent.buyer],
      );
      if (limits.recent >= 20 || limits.buyer_recent >= 3 || limits.buyer_active) {
        await client.query("ROLLBACK");
        return false;
      }
    }
    const balance = await readSellerBalance(order.pay_to);
    const committed = await committedTreasury(client, order.pay_to, order.id);
    const currentCost = sellerJobCost();
    const quotedCost = BigInt(order.quoted_operating_cost ?? "0");
    const operatingReserve = quotedCost > currentCost ? quotedCost : currentCost;
    if (!canAffordOrder(balance, committed, order.amount, order.supplier_budget, operatingReserve) ||
        (order.supplier_provider === 'vouch' && !await canReserveVouch(client, order))) {
      await client.query("ROLLBACK");
      return false;
    }
    const result = await client.query(
      `UPDATE taskroute_orders SET treasury_hold_until =
         CASE WHEN $2='evm' THEN LEAST(expires_at,now()+interval '2 minutes') ELSE expires_at END, treasury_method=$2,
         evm_buyer=$3, evm_intent_proof=$4, evm_prepared_at=CASE WHEN $2='evm' THEN now() END
       WHERE id=$1 AND status='quoted' AND expires_at>now()
         AND (treasury_method IS NULL OR ($2='native' AND treasury_method=$2))`,
      [order.id, method, intent?.buyer ?? null, intent?.proof ?? null],
    );
    await client.query("COMMIT");
    return result.rowCount === 1;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function findEvmIntent(id: string) {
  const result = await (await database()).query<{
    evm_buyer: string | null; evm_intent_proof: string | null; treasury_hold_until: Date | null; treasury_method: string | null;
  }>(
    "SELECT evm_buyer,evm_intent_proof,treasury_hold_until,treasury_method FROM taskroute_orders WHERE id=$1", [id],
  );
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

export async function reconcileNativePayment(order: StoredOrder) {
  if (order.settlement_verified || !["settling", "needs_review"].includes(order.status) ||
      !await mirrorPayment(order)) return order;
  const result = await (await database()).query<StoredOrder>(
    `UPDATE taskroute_orders SET status='paid',settlement_verified=true,failure=NULL,updated_at=now()
     WHERE id=$1 AND payment_tx=$2 AND NOT settlement_verified AND status IN ('settling','needs_review')
       AND buyer_account=$3 AND pay_to=$4 AND amount=$5::bigint AND payment_network=$6 RETURNING *`,
    [order.id, order.payment_tx, order.buyer_account, order.pay_to, order.amount, network],
  );
  return result.rows[0] ?? await findOrder(order.id) ?? order;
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

export async function claimPaidOrder(seller: string, supportsRhizo = false) {
  const result = await (await database()).query<StoredOrder>(
    `UPDATE taskroute_orders SET status='fulfilling',updated_at=now()
     WHERE id=(SELECT id FROM taskroute_orders WHERE status='paid' AND settlement_verified AND pay_to=$1 AND ($2::boolean OR supplier_provider<>'rhizo')
               ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [seller, supportsRhizo],
  );
  const order = result.rows[0];
  if (!order) return null;
  if (order.deadline_at <= new Date()) {
    await holdSupplierAttempt(order.id, "The delivery deadline expired before the supplier call.");
    return null;
  }
  return { id: order.id, task: order.task, requestHash: order.supplier_request_hash, marketPlan: order.market_plan ?? null, supplierChoice: order.pair, supplierBudget: order.supplier_budget,
    supplierProvider: order.supplier_provider, supplierOfferAtomic: order.supplier_offer_atomic,
    supplierTransaction: order.supplier_tx ?? undefined };
}

export async function beginSupplierAttempt(id: string, txId: string, amount: string, atomic?: string) {
  const result = await (await database()).query(
    `WITH claimed AS (
       UPDATE taskroute_orders SET supplier_tx=$2,supplier_intent=$3,supplier_spend_atomic=$4,updated_at=now()
       WHERE id=$1 AND status='fulfilling' AND supplier_tx IS NULL AND deadline_at>now()
         AND $3::bigint>0 AND $3::bigint<=supplier_budget
         AND settlement_verified
         AND ((supplier_provider IN ('oracle7','rhizo') AND $4::bigint IS NULL)
           OR (supplier_provider='vouch' AND $4::bigint>0 AND $4::bigint<=supplier_offer_atomic))
       RETURNING id,supplier_provider
     )
     INSERT INTO taskroute_supplier_attempts (transaction_id,order_id,provider,budgeted_tinybars,token_atomic,status)
     SELECT $2,id,supplier_provider,$3,$4,'pending' FROM claimed`,
    [id, txId, amount, atomic ?? null],
  );
  return result.rowCount === 1;
}

export async function finishSupplierAttempt(id: string, result: Delivery, transaction: string) {
  await (await database()).query(
    `WITH completed AS (
       UPDATE taskroute_orders
       SET status=CASE WHEN deadline_at>now() THEN 'delivered' ELSE 'needs_review' END,
         supplier_cost=supplier_intent,
         result=CASE WHEN deadline_at>now() THEN $3::jsonb ELSE NULL END,
         failure=CASE WHEN deadline_at<=now() THEN 'The delivery deadline passed. The order will be reviewed for a refund.' END,
         updated_at=now()
       WHERE id=$1 AND supplier_tx=$2 AND status='fulfilling' RETURNING id,supplier_tx
     )
     UPDATE taskroute_supplier_attempts AS attempt SET status='confirmed',updated_at=now()
     FROM completed WHERE attempt.order_id=completed.id AND attempt.transaction_id=completed.supplier_tx`,
     [id, transaction, JSON.stringify(result)],
  );
}

export async function holdSupplierAttempt(id: string, reason: string, paid = false) {
  await (await database()).query(
    `WITH held AS (
       UPDATE taskroute_orders SET status='needs_review',failure=$2,updated_at=now(),
         supplier_cost=CASE WHEN $3::boolean THEN supplier_intent ELSE supplier_cost END
       WHERE id=$1 AND status='fulfilling' RETURNING id,supplier_tx
     )
     UPDATE taskroute_supplier_attempts AS attempt SET status='confirmed',updated_at=now()
     FROM held WHERE $3::boolean AND attempt.order_id=held.id AND attempt.transaction_id=held.supplier_tx`,
     [id, reason, paid],
  );
}

export function buyerOrderView(order: StoredOrder) {
  return {
    id: order.id,
    status: order.status,
    result: order.settlement_verified && order.status === "delivered" ? order.result ?? undefined : undefined,
    failure: order.failure ?? undefined,
    transaction: order.settlement_verified ? order.payment_tx : undefined,
    supplierTransaction: BigInt(order.supplier_cost) > 0n ? order.supplier_tx : undefined,
    refundTransaction: order.status === "refunded" ? order.refund_tx : undefined,
    amountPaid: order.settlement_verified ? order.amount : undefined,
    amountRefunded: order.status === "refunded" ? order.refund_amount : undefined,
  };
}

export function orderView(order: StoredOrder) {
  const income = order.settlement_verified && order.status === "delivered" ? BigInt(order.amount) : 0n;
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

export type UnreconciledSupplier = {
  id: string;
  supplier_tx: string;
  supplier_intent: string;
  supplier_provider: StoredOrder['supplier_provider'];
  supplier_spend_atomic: string | null;
};

export async function listSupplierReviews(seller: string, id?: string) {
  const result = await (await database()).query<UnreconciledSupplier>(
    `SELECT id,supplier_tx,supplier_intent,supplier_provider,supplier_spend_atomic
     FROM taskroute_orders WHERE pay_to=$1 AND settlement_verified AND status='needs_review'
       AND supplier_tx IS NOT NULL AND refund_tx IS NULL AND supplier_intent>0 AND supplier_cost=0 AND NOT supplier_failed
       AND ($2::uuid IS NULL OR id=$2)
     ORDER BY supplier_checked_at DESC NULLS LAST, updated_at DESC LIMIT 100`,
    [seller, id ?? null],
  );
  return result.rows;
}

const supplierProbeLimit = 12;

export async function claimSupplierReconciliationForRefund(seller: string) {
  const result = await (await database()).query<UnreconciledSupplier>(
    `UPDATE taskroute_orders SET supplier_checked_at=now(),supplier_probe_count=supplier_probe_count+1
     WHERE id=(SELECT id FROM taskroute_orders WHERE pay_to=$1 AND settlement_verified
       AND status='needs_review' AND refund_tx IS NULL AND supplier_tx IS NOT NULL
       AND supplier_intent>0 AND supplier_cost=0 AND NOT supplier_failed AND supplier_probe_count<$2
       AND updated_at<now()-interval '20 seconds'
       AND (supplier_checked_at IS NULL OR supplier_checked_at<now()-interval '1 minute')
       ORDER BY supplier_checked_at NULLS FIRST, updated_at FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING id,supplier_tx,supplier_intent,supplier_provider,supplier_spend_atomic`, [seller, supplierProbeLimit],
  );
  return result.rows[0] ?? null;
}

export async function flagExhaustedSupplierProbes(seller: string) {
  // Also catches a restart between claiming the last observation and recording its result.
  await (await database()).query(
    `WITH exhausted AS (
       UPDATE taskroute_orders SET failure='Supplier settlement needs manual review. Do not retry this payment.',
         supplier_probe_count=$2::integer+1,updated_at=now()
       WHERE pay_to=$1 AND settlement_verified AND status='needs_review' AND refund_tx IS NULL
         AND supplier_tx IS NOT NULL AND supplier_intent>0 AND supplier_cost=0 AND NOT supplier_failed
         AND supplier_probe_count=$2 AND supplier_checked_at<now()-interval '1 minute'
       RETURNING id,supplier_tx
     )
     UPDATE taskroute_supplier_attempts AS attempt SET status='operator_review',updated_at=now()
     FROM exhausted WHERE attempt.order_id=exhausted.id AND attempt.transaction_id=exhausted.supplier_tx`,
    [seller, supplierProbeLimit],
  );
}

async function reconcileSupplierAttempt(id: string, seller: string, transaction: string, successful: boolean) {
  await (await database()).query(
    `WITH reconciled AS (
       UPDATE taskroute_orders SET supplier_cost=CASE WHEN $4::boolean THEN supplier_intent ELSE 0 END,
         supplier_failed=NOT $4::boolean,updated_at=now()
       WHERE id=$1 AND pay_to=$2 AND supplier_tx=$3 AND supplier_intent>0 AND supplier_cost=0
         AND NOT supplier_failed AND status='needs_review' AND settlement_verified AND refund_tx IS NULL
       RETURNING id,supplier_tx
     )
     UPDATE taskroute_supplier_attempts AS attempt
     SET status=CASE WHEN $4::boolean THEN 'confirmed' ELSE 'failed' END,updated_at=now()
     FROM reconciled WHERE attempt.order_id=reconciled.id AND attempt.transaction_id=reconciled.supplier_tx`,
    [id, seller, transaction, successful],
  );
}

export async function recordReconciledSupplierDebit(id: string, seller: string, transaction: string) {
  await reconcileSupplierAttempt(id, seller, transaction, true);
}

export async function recordReconciledSupplierFailure(id: string, seller: string, transaction: string) {
  await reconcileSupplierAttempt(id, seller, transaction, false);
}

export async function recordEvmPayment(payment: {
  id: string; seller: string; buyer: string; from: string; transaction: string; hash: string; proof: string; consensusAt: string;
}) {
  const { id, seller, buyer, from, transaction, hash, proof, consensusAt } = payment;
  const fingerprint = "evm:" + hash + ":" + proof;
  const client = await (await database()).connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["taskroute-treasury:" + seller]);
    const locked = await client.query<StoredOrder & { evm_buyer: string | null; evm_intent_proof: string | null; treasury_method: string | null }>(
      "SELECT * FROM taskroute_orders WHERE id=$1 FOR UPDATE", [id],
    );
    const order = locked.rows[0];
    // Older clients prepared before the browser supplied a proof. Only an existing EVM reservation can use that path.
    if (!order || order.pay_to !== seller || order.treasury_method !== "evm" || (order.evm_intent_proof !== null &&
        (order.evm_buyer !== from || order.evm_intent_proof !== proof))) {
      await client.query("ROLLBACK");
      return null;
    }
    if (order.payment_tx === transaction && order.payment_fingerprint === fingerprint) {
      await client.query("COMMIT");
      return { kind: "order" as const, order };
    }
    if (order.status !== "quoted") {
      if (order.payment_tx === transaction || !order.settlement_verified) {
        await client.query("ROLLBACK");
        return null;
      }
      const recorded = await client.query(
        `INSERT INTO taskroute_evm_unmatched (transaction_id,evm_hash,order_id,seller,buyer,amount,consensus_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (transaction_id) DO UPDATE SET transaction_id=EXCLUDED.transaction_id
         WHERE taskroute_evm_unmatched.order_id=EXCLUDED.order_id AND taskroute_evm_unmatched.evm_hash=EXCLUDED.evm_hash`,
        [transaction, hash, id, order.pay_to, buyer, order.amount, consensusAt],
      );
      await client.query("COMMIT");
      return recorded.rowCount === 1 ? { kind: "unmatched" as const, transaction } : null;
    }
    const saved = await client.query<StoredOrder>(
      `UPDATE taskroute_orders SET status=CASE WHEN treasury_hold_until>now()
          AND to_timestamp($5::double precision) <= treasury_hold_until
          AND (evm_prepared_at IS NULL OR to_timestamp($5::double precision) >= evm_prepared_at)
          AND deadline_at>now() THEN 'paid' ELSE 'needs_review' END,
        settlement_verified=true, buyer_account=$2, payment_tx=$3, payment_fingerprint=$4, updated_at=now()
       WHERE id=$1 RETURNING *`, [id, buyer, transaction, fingerprint, consensusAt],
    );
    await client.query("COMMIT");
    return { kind: "order" as const, order: saved.rows[0] };
  } catch (error) {
    await client.query("ROLLBACK");
    if ((error as { code?: string }).code === "23505") return null;
    throw error;
  } finally {
    client.release();
  }
}
