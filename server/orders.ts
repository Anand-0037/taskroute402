import { scoutbookFeed } from "../lib/scoutbook-task";
import { conditionalMarketId, meetsThreshold, type ConditionalDecision, type ConditionalReceipt, type MarketReading } from "../lib/conditional-market";
import { composedWorkId, scoutbookStepInput, type ComposedPaidStep } from "../lib/composed-work";
import { mixedLookupsMatch, mixedWorkId, readMixedLookups, type MixedLookupResult, type MixedLookupStep } from "../lib/mixed-work";
import { marketSnapshotData } from "../lib/market-receipt";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Pool, type PoolClient } from "pg";
import type { MarketTaskPlan } from "./market-task";
import type { SupplierDecision } from "./supplier-routing";
import { mirrorPayment, network, type NativePaymentObservation } from "./hedera-payments";
import { buyerReceiptDetails } from "./buyer-receipt-details";
import { dependentTextCommitment, readTextTransform } from "./composed-dependency";
import { nativeObservationWindowMs } from "./native-payment-evidence";
import { vouchBalance } from "./vouch";
import { rhizoCommitment } from "./rhizo";
import { isMarketPair } from "./worker-supplier";
import { reportReadinessError } from "./readiness-observations";
import { canAffordOrder, maximumRefundFee, readSellerBalance, sellerJobCost } from "./treasury";
import { orderDbConnectTimeoutMs, orderDbQueryTimeoutMs, orderDbStatementTimeoutMs, supplierPurchaseTimeoutMs } from "./worker-timing";

export type OrderStatus = "quoted" | "settling" | "paid" | "fulfilling" | "delivered" | "needs_review" | "refund_pending" | "refunded";
export type Delivery = { kind: "text" | "svg" | "image"; content: string; confirmation?: MarketReading; conditionalOutcome?: ConditionalReceipt["outcome"]; lookupResults?: MixedLookupResult[]; scoutbookSourceText?: string };

export type StoredOrder = {
  id: string;
  task: string;
  pair: string;
  amount: string;
  supplier_budget: string;
  supplier_provider: "oracle7" | "vouch" | "rhizo" | "scoutbook";
  subcontract_kind?: "market_brief" | "conditional_market" | "composed_work" | "composed_scoutbook" | "composed_independent_scoutbook" | "mixed_work" | "scoutbook_feed" | null;
  subcontract_claim?: string | null;
  composed_requires_rhizo?: boolean | null;
  mixed_lookups?: MixedLookupStep[] | null;
  mixed_lookup_results?: MixedLookupResult[] | null;
  conditional_decision?: ConditionalDecision | null;
  supplier_request_hash?: string | null;
  supplier_offer_atomic: string | null;
  supplier_spend_atomic: string | null;
  market_plan?: MarketTaskPlan | null;
  supplier_decision?: SupplierDecision | null;
  deadline_at: Date;
  expires_at: Date;
  pay_to: string;
  fee_payer: string;
  payment_network?: typeof network;
  quoted_operating_cost?: string | null;
  quoted_refund_loss?: string | null;
  status: OrderStatus | "subcontract_paid" | "subcontract_fulfilling" | "subcontract_review";
  buyer_account: string | null;
  payment_tx: string | null;
  payment_fingerprint: string | null;
  settlement_verified: boolean;
  payment_claimed_at?: Date | null;
  native_payment_valid_until?: Date | null;
  native_payment_submissions?: number | null;
  native_payment_acknowledged_at?: Date | null;
  buyer_payment_resolution?: "failed" | "operator_review" | null;
  delivered_at?: Date | null;
  supplier_tx: string | null;
  supplier_intent: string;
  supplier_cost: string;
  refund_tx: string | null;
  refund_amount: string;
  refund_fee: string;
  refund_failure_fees?: string;
  result: Delivery | null;
  failure: string | null;
  updated_at: Date;
};

const schema = `
  CREATE TABLE IF NOT EXISTS taskroute_checkout_control (
    network text NOT NULL CHECK (network='hedera:testnet'),
    seller text NOT NULL CHECK (seller ~ '^0[.]0[.][1-9][0-9]{0,18}$'),
    paused boolean NOT NULL,
    changed_at timestamptz NOT NULL,
    PRIMARY KEY (network,seller)
  );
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
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS refund_failure_fees bigint NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS taskroute_failed_refunds (
    transaction_id text PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES taskroute_orders(id),
    fee bigint NOT NULL CHECK (fee >= 0),
    consensus_at text NOT NULL,
    failure_code text NOT NULL,
    replacement_tx text UNIQUE,
    recorded_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS taskroute_single_refund_replacement_idx ON taskroute_failed_refunds(order_id)
    WHERE replacement_tx IS NOT NULL;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS supplier_failed boolean NOT NULL DEFAULT false;
  CREATE INDEX IF NOT EXISTS taskroute_queue_idx ON taskroute_orders(status, updated_at);
  CREATE INDEX IF NOT EXISTS taskroute_treasury_spend_idx ON taskroute_orders(pay_to, updated_at)
    WHERE settlement_verified AND (status IN ('delivered','refunded') OR supplier_cost>0);
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS payment_checked_at timestamptz;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS payment_claimed_at timestamptz;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS native_payment_valid_until timestamptz;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS native_payment_submissions smallint
    CHECK (native_payment_submissions BETWEEN 0 AND 2);
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS native_payment_last_submitted_at timestamptz;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS native_payment_acknowledged_at timestamptz;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS buyer_payment_resolution text
    CHECK (buyer_payment_resolution IN ('failed','operator_review'));
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS treasury_hold_until timestamptz;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS treasury_method text;
  CREATE INDEX IF NOT EXISTS taskroute_idle_quotes_idx ON taskroute_orders(pay_to,expires_at,id)
    WHERE status='quoted' AND treasury_method IS NULL AND payment_tx IS NULL;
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
  ALTER TABLE taskroute_supplier_attempts ADD COLUMN IF NOT EXISTS validated_result jsonb;
  ALTER TABLE taskroute_supplier_attempts ADD COLUMN IF NOT EXISTS subcontract_position smallint
    CHECK (subcontract_position IN (1,2));
  CREATE UNIQUE INDEX IF NOT EXISTS taskroute_supplier_attempt_step_idx
    ON taskroute_supplier_attempts(order_id,subcontract_position) WHERE subcontract_position IS NOT NULL;
  CREATE INDEX IF NOT EXISTS taskroute_supplier_attempt_order_idx ON taskroute_supplier_attempts(order_id);
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS subcontract_kind text;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS composed_requires_rhizo boolean;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS mixed_lookups jsonb;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS mixed_lookup_results jsonb;
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='taskroute_orders'::regclass
      AND conname='taskroute_orders_supported_subcontract_check' AND strpos(pg_get_constraintdef(oid), 'composed_independent_scoutbook') > 0) THEN
      ALTER TABLE taskroute_orders DROP CONSTRAINT IF EXISTS taskroute_orders_subcontract_kind_check;
      ALTER TABLE taskroute_orders DROP CONSTRAINT IF EXISTS taskroute_orders_supported_subcontract_check;
      ALTER TABLE taskroute_orders ADD CONSTRAINT taskroute_orders_supported_subcontract_check
        CHECK (subcontract_kind IN ('market_brief','conditional_market','composed_work','composed_scoutbook','composed_independent_scoutbook','mixed_work','scoutbook_feed'));
    END IF;
  END $$;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS conditional_decision jsonb;
  ALTER TABLE taskroute_orders ADD COLUMN IF NOT EXISTS subcontract_claim uuid;
  CREATE TABLE IF NOT EXISTS taskroute_subcontracts (
    order_id uuid NOT NULL REFERENCES taskroute_orders(id) ON DELETE CASCADE,
    position smallint NOT NULL CHECK (position IN (1,2)),
    budget_tinybars bigint NOT NULL CHECK (budget_tinybars > 0),
    transaction_id text UNIQUE REFERENCES taskroute_supplier_attempts(transaction_id),
    checked_at timestamptz,
    probe_count integer NOT NULL DEFAULT 0,
    PRIMARY KEY (order_id, position)
  );
  ALTER TABLE taskroute_subcontracts ADD COLUMN IF NOT EXISTS provider text;
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='taskroute_subcontracts'::regclass
      AND conname='taskroute_subcontracts_supported_provider_check' AND strpos(pg_get_constraintdef(oid), 'position')=0) THEN
      ALTER TABLE taskroute_subcontracts DROP CONSTRAINT IF EXISTS taskroute_subcontracts_provider_check;
      ALTER TABLE taskroute_subcontracts DROP CONSTRAINT IF EXISTS taskroute_subcontracts_supported_provider_check;
      ALTER TABLE taskroute_subcontracts ADD CONSTRAINT taskroute_subcontracts_supported_provider_check
        CHECK (provider IN ('oracle7','rhizo','scoutbook'));
    END IF;
  END $$;
  ALTER TABLE taskroute_subcontracts ADD COLUMN IF NOT EXISTS input text CHECK (char_length(input) BETWEEN 1 AND 1000);
  ALTER TABLE taskroute_subcontracts ADD COLUMN IF NOT EXISTS request_hash text CHECK (request_hash ~ '^[0-9a-f]{64}$');
  ALTER TABLE taskroute_subcontracts ADD COLUMN IF NOT EXISTS label text CHECK (char_length(label) BETWEEN 1 AND 160);
  ALTER TABLE taskroute_subcontracts ADD COLUMN IF NOT EXISTS input_source text
    CHECK (input_source IS NULL OR (input_source='prior_text' AND position=2 AND provider IS NOT DISTINCT FROM 'rhizo'));
  CREATE INDEX IF NOT EXISTS taskroute_expired_rhizo_idx ON taskroute_orders(pay_to, expires_at, id)
    WHERE status='quoted' AND supplier_provider='rhizo' AND payment_tx IS NULL AND task<>'';
  CREATE TABLE IF NOT EXISTS taskroute_public_admission (
    id uuid PRIMARY KEY,
    scope text NOT NULL,
    caller text NOT NULL,
    counted_until timestamptz NOT NULL,
    active_until timestamptz
  );
  CREATE INDEX IF NOT EXISTS taskroute_public_admission_scope_idx ON taskroute_public_admission(scope, counted_until);
  CREATE TABLE IF NOT EXISTS taskroute_planner_calls (
    id uuid PRIMARY KEY,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    provider text NOT NULL,
    model text NOT NULL,
    reserved_nano_usd bigint NOT NULL CHECK (reserved_nano_usd>0),
    usage_nano_usd bigint CHECK (usage_nano_usd>=0),
    input_tokens integer CHECK (input_tokens>=0),
    output_tokens integer CHECK (output_tokens>=0),
    outcome text NOT NULL DEFAULT 'pending'
  );
  CREATE INDEX IF NOT EXISTS taskroute_planner_calls_started_idx ON taskroute_planner_calls(started_at);
  CREATE TABLE IF NOT EXISTS taskroute_readiness_snapshots (
    cache_key text PRIMARY KEY,
    snapshot jsonb,
    expires_at timestamptz NOT NULL,
    refresh_token uuid,
    refresh_until timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS taskroute_buyer_reconciliation_idx ON taskroute_orders(pay_to, payment_checked_at, updated_at)
    WHERE NOT settlement_verified AND status IN ('settling','needs_review') AND payment_tx IS NOT NULL;
`;

let pool: Pool | undefined;
let ready: Promise<void> | undefined;

export function orderDatabasePool() {
  if (!process.env.DATABASE_URL) throw Error("Order database is unavailable.");
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL, max: 5, allowExitOnIdle: true,
      connectionTimeoutMillis: orderDbConnectTimeoutMs,
      statement_timeout: orderDbStatementTimeoutMs,
      query_timeout: orderDbQueryTimeoutMs,
    });
    // pg has already discarded this idle connection. The next query can acquire a new one.
    pool.on("error", error => reportReadinessError("order-database-idle-connection", error));
  }
  return pool;
}

export async function database() {
  const pool = orderDatabasePool();
  ready ??= (async () => {
    const client = await pool.connect();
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

export class QuoteCapacityReached extends Error {}

export class CheckoutPaused extends Error {
  constructor() {
    super("Hedera testnet checkout is paused.");
    this.name = "CheckoutPaused";
  }
}

type CheckoutControlState = { paused: boolean; changedAt: string | null };
type CheckoutControlRow = { paused: boolean; changedAt: Date | null };
const checkoutSeller = /^0\.0\.[1-9]\d{0,18}$/;

function requireCheckoutSeller(seller: string) {
  if (!checkoutSeller.test(seller)) throw Error("Use a valid numeric Hedera testnet seller account.");
}

async function readIntakePaused(db: Pick<PoolClient, "query">, seller: string) {
  requireCheckoutSeller(seller);
  const { rows: [control] } = await db.query<{ paused: boolean }>(
    "SELECT paused FROM taskroute_checkout_control WHERE network='hedera:testnet' AND seller=$1", [seller],
  );
  return control?.paused === true;
}

export async function checkoutIntakePaused(seller: string) {
  return readIntakePaused(await database(), seller);
}

// These counts describe recorded work and may not include a transfer the buyer has yet to report.
export async function readCheckoutControl(seller: string) {
  requireCheckoutSeller(seller);
  const { rows: [control] } = await (await database()).query<CheckoutControlRow & {
    openQuotes: number; preparedPayments: number; settlingPayments: number; paidOrFulfilling: number;
    inReview: number; refundsPending: number; unmatchedPayments: number;
  }>(
    `WITH counts AS (
       SELECT COUNT(*) FILTER (WHERE status='quoted' AND treasury_method IS NULL AND payment_tx IS NULL
         AND expires_at>statement_timestamp() AND deadline_at>statement_timestamp())::int AS "openQuotes",
         COUNT(*) FILTER (WHERE status='quoted' AND payment_tx IS NULL AND deadline_at>statement_timestamp()
           AND (treasury_method='evm' OR (treasury_method='native' AND expires_at>statement_timestamp())))::int AS "preparedPayments",
         COUNT(*) FILTER (WHERE status='settling')::int AS "settlingPayments",
         COUNT(*) FILTER (WHERE status IN ('paid','fulfilling','subcontract_paid','subcontract_fulfilling'))::int AS "paidOrFulfilling",
         COUNT(*) FILTER (WHERE status IN ('needs_review','subcontract_review') AND refund_tx IS NULL AND
           (settlement_verified OR (payment_tx IS NOT NULL AND buyer_payment_resolution IS DISTINCT FROM 'failed')))::int AS "inReview",
         COUNT(*) FILTER (WHERE status='refund_pending' OR
           (status='needs_review' AND refund_tx IS NOT NULL AND refund_amount=0))::int AS "refundsPending"
       FROM taskroute_orders WHERE pay_to=$1 AND payment_network='hedera:testnet'
         AND status IN ('quoted','settling','paid','fulfilling','subcontract_paid','subcontract_fulfilling',
           'needs_review','subcontract_review','refund_pending')
     )
     SELECT COALESCE(control.paused,false) AS paused,control.changed_at AS "changedAt",counts.*,
       (SELECT COUNT(*)::int FROM taskroute_evm_unmatched WHERE seller=$1 AND payment_network='hedera:testnet'
         AND resolved_at IS NULL) AS "unmatchedPayments"
     FROM counts LEFT JOIN taskroute_checkout_control control ON control.network='hedera:testnet' AND control.seller=$1`,
    [seller],
  );
  return { ...control, changedAt: control.changedAt?.toISOString() ?? null };
}

export async function setCheckoutPaused(seller: string, paused: boolean): Promise<CheckoutControlState> {
  requireCheckoutSeller(seller);
  if (typeof paused !== "boolean") throw Error("Specify whether checkout intake should pause.");
  const client = await (await database()).connect();
  try {
    await client.query("BEGIN");
    // A state change owns both intake locks. Quote issuance and reservation each own only their respective lock.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["taskroute-quote-issuance:" + seller]);
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["taskroute-treasury:" + seller]);
    const { rows: [control] } = await client.query<CheckoutControlRow>(
      "INSERT INTO taskroute_checkout_control (network,seller,paused,changed_at) " +
        "VALUES ('hedera:testnet',$1,$2,clock_timestamp()) ON CONFLICT (network,seller) DO UPDATE " +
        "SET paused=EXCLUDED.paused,changed_at=CASE WHEN taskroute_checkout_control.paused IS DISTINCT FROM EXCLUDED.paused " +
        'THEN clock_timestamp() ELSE taskroute_checkout_control.changed_at END RETURNING paused,changed_at AS "changedAt"',
      [seller, paused],
    );
    await client.query("COMMIT");
    return { paused: control.paused, changedAt: control.changedAt?.toISOString() ?? null };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function issueQuote(args: {
  task: string; pair: string; amount: string; supplierBudget: string; payTo: string;
  feePayer: string; deadlineAt: Date; expiresAt: Date;
  supplierProvider?: StoredOrder['supplier_provider']; supplierOfferAtomic?: string; marketPlan?: MarketTaskPlan;
  supplierDecision?: SupplierDecision; supplierRequestHash?: string;
  operatingCost?: string; refundLoss?: string;
  subcontractBudgets?: readonly [string, string];
  composedSteps?: readonly [ComposedPaidStep, ComposedPaidStep];
  mixedLookups?: readonly MixedLookupStep[];
}) {
  const { composedSteps, mixedLookups } = args;
  const scoutbookSteps = composedSteps?.filter(step => step.provider === "scoutbook") ?? [];
  const [firstStep, secondStep] = composedSteps ?? [];
  const dependentScoutbook = scoutbookSteps.length === 1 && firstStep?.provider === "scoutbook" &&
    secondStep?.provider === "rhizo" && secondStep.inputSource === "prior_text" &&
    readTextTransform(secondStep.input)?.kind === "summarize";
  const independentScoutbook = scoutbookSteps.length === 1 && composedSteps?.every(step => step.inputSource === undefined) &&
    composedSteps.some(step => step.provider === "oracle7" ? isMarketPair(step.input) :
      step.provider === "rhizo" && !!step.input.trim() && step.input.length <= 1000 && step.requestHash === rhizoCommitment(step.input));
  const scoutbookKind = dependentScoutbook ? "composed_scoutbook" :
    independentScoutbook ? "composed_independent_scoutbook" : undefined;
  if (scoutbookSteps.length && (!scoutbookKind || composedSteps?.length !== 2 || !firstStep ||
      args.supplierProvider !== firstStep.provider || args.pair !== "COMPOSED" ||
      scoutbookSteps[0].input !== scoutbookStepInput || scoutbookSteps[0].inputSource !== undefined ||
      scoutbookSteps[0].requestHash !== null || mixedLookups || args.subcontractBudgets ||
      args.marketPlan || args.supplierOfferAtomic || args.supplierRequestHash)) {
    throw Error("Invalid Scoutbook composition.");
  }
  if (args.supplierProvider === "scoutbook" && !scoutbookKind &&
      (args.pair !== "SCOUTBOOK" || composedSteps || args.subcontractBudgets ||
      args.marketPlan || args.supplierOfferAtomic || args.supplierRequestHash)) {
    throw Error("Invalid Scoutbook order scope.");
  }
  if (mixedLookups && (args.subcontractBudgets || composedSteps || args.marketPlan?.conditionalVerification ||
      !readMixedLookups(mixedLookups))) throw Error("Invalid mixed-order lookup plan.");
  if (composedSteps && (composedSteps.length !== 2 || args.subcontractBudgets || args.marketPlan ||
      args.supplierOfferAtomic || args.supplierProvider === "vouch" || composedSteps.some((step, index) =>
        !step.input.trim() || step.input.length > 1000 ||
        !step.label.trim() || step.label.length > 160 || /[\x00-\x1f\x7f]/.test(step.label) ||
        (step.inputSource !== undefined && (step.inputSource !== "prior_text" || index !== 1 ||
          step.provider !== "rhizo" || (composedSteps[0].provider !== "rhizo" && !dependentScoutbook) ||
          !readTextTransform(step.input) || step.requestHash !== dependentTextCommitment(step.input))) ||
        (step.provider === "rhizo" ? !/^[0-9a-f]{64}$/.test(step.requestHash ?? "") :
          (step.provider !== "oracle7" && !(scoutbookKind && step.provider === "scoutbook")) ||
          step.requestHash !== null)))) {
    throw Error("Invalid composed order steps.");
  }
  const [first, second] = composedSteps ? [composedSteps[0].budget, composedSteps[1].budget] : args.subcontractBudgets ?? [null, null];
  if ((composedSteps || args.subcontractBudgets) && (!first || !second || BigInt(first) <= 0n || BigInt(second) <= 0n ||
      BigInt(first) + BigInt(second) !== BigInt(args.supplierBudget))) throw Error("Invalid subcontract budgets.");
  const db = await database();
  const id = randomUUID();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Use a separate lock from checkout reservation. Anonymous quotes never reserve funds.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["taskroute-quote-issuance:" + args.payTo]);
    if (await readIntakePaused(client, args.payTo)) throw new CheckoutPaused();
    const { rowCount } = await client.query(
      "SELECT 1 FROM taskroute_orders WHERE pay_to=$1 AND status='quoted' AND treasury_method IS NULL " +
      "AND payment_tx IS NULL AND expires_at>statement_timestamp() LIMIT 60", [args.payTo],
    );
    if (rowCount === 60) throw new QuoteCapacityReached("Unpaid quote capacity reached.");
    const result = await client.query<StoredOrder>(
      `WITH created AS (
         INSERT INTO taskroute_orders (id,task,pair,amount,supplier_budget,pay_to,fee_payer,deadline_at,expires_at,supplier_provider,supplier_offer_atomic,market_plan,supplier_decision,supplier_request_hash,quoted_operating_cost,quoted_refund_loss,subcontract_kind,mixed_lookups,composed_requires_rhizo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::text,$11,$12::jsonb,$13::jsonb,$14,$15,$16,
           CASE WHEN $21::text IS NOT NULL THEN $21::text
             WHEN $20::jsonb IS NOT NULL THEN 'mixed_work'
             WHEN $10::text='scoutbook' THEN 'scoutbook_feed' WHEN $19::jsonb IS NOT NULL THEN 'composed_work'
             WHEN $17::bigint IS NOT NULL THEN 'market_brief'
             WHEN $12::jsonb ? 'conditionalVerification' THEN 'conditional_market' END,$20::jsonb,$22::boolean) RETURNING *
       ), steps AS (
         INSERT INTO taskroute_subcontracts (order_id,position,budget_tinybars,provider,input,request_hash,label,input_source)
         SELECT created.id, budgets.position, budgets.amount, step.value->>'provider', step.value->>'input',
           step.value->>'requestHash', step.value->>'label', step.value->>'inputSource'
         FROM created CROSS JOIN (VALUES (1,$17::bigint),(2,$18::bigint)) AS budgets(position,amount)
         LEFT JOIN LATERAL jsonb_array_elements($19::jsonb) WITH ORDINALITY AS step(value,position)
           ON step.position=budgets.position
         WHERE created.subcontract_kind IN ('market_brief','composed_work','composed_scoutbook','composed_independent_scoutbook')
       )
       SELECT * FROM created`,
      [id, args.task, args.pair, args.amount, args.supplierBudget, args.payTo, args.feePayer, args.deadlineAt, args.expiresAt,
        args.supplierProvider ?? 'oracle7', args.supplierOfferAtomic ?? null, args.marketPlan ? JSON.stringify(args.marketPlan) : null,
        args.supplierDecision ? JSON.stringify(args.supplierDecision) : null, args.supplierRequestHash ?? null,
        args.operatingCost ?? null, args.refundLoss ?? null, first, second, composedSteps ? JSON.stringify(composedSteps) : null,
        mixedLookups ? JSON.stringify(mixedLookups) : null, scoutbookKind ?? null,
        independentScoutbook ? composedSteps!.some(step => step.provider === "rhizo") : null],
    );
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function findOrder(id: string) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) return null;
  const result = await (await database()).query<StoredOrder>("SELECT * FROM taskroute_orders WHERE id=$1", [id]);
  return result.rows[0] ?? null;
}

async function committedTreasury(db: Pool | PoolClient, seller: string, exclude: string | null, observedSince?: string) {
  const result = await db.query<{ committed: string; tokens: string; unchanged: boolean }>(
    `SELECT COALESCE(SUM(amount - refund_amount + $3::bigint + GREATEST(quoted_operating_cost, $4::bigint) +
       CASE WHEN supplier_failed THEN 0 ELSE GREATEST(supplier_budget - supplier_cost, 0) END),0)
     + (SELECT COALESCE(SUM(amount + $3::bigint),0) FROM taskroute_evm_unmatched WHERE seller=$1 AND resolved_at IS NULL) AS committed,
     ($5::timestamptz IS NULL OR (
       clock_timestamp() < $5::timestamptz + interval '8 seconds'
       AND NOT EXISTS (SELECT 1 FROM taskroute_orders WHERE pay_to=$1 AND updated_at>=$5::timestamptz
         AND settlement_verified AND (status IN ('delivered','refunded') OR supplier_cost>0))
       AND NOT EXISTS (SELECT 1 FROM taskroute_evm_unmatched WHERE seller=$1 AND resolved_at>=$5::timestamptz)
     )) AS unchanged,
     COALESCE(SUM(supplier_offer_atomic) FILTER (WHERE supplier_provider='vouch'),0)::text AS tokens
     FROM taskroute_orders WHERE pay_to=$1 AND id IS DISTINCT FROM $2::uuid
       AND (
         (status='quoted' AND treasury_hold_until>now())
         OR (status IN ('settling','paid','fulfilling','needs_review','refund_pending','subcontract_paid','subcontract_fulfilling','subcontract_review')
           AND (settlement_verified OR (payment_tx IS NOT NULL AND buyer_payment_resolution IS DISTINCT FROM 'failed')))
       )`, [seller, exclude, maximumRefundFee.toString(), sellerJobCost().toString(), observedSince ?? null],
  );
  const [row] = result.rows;
  return row.unchanged ? { hbar: BigInt(row.committed), tokens: BigInt(row.tokens) } : null;
}

export async function recentRefundLosses(seller: string) {
  const { rows: [row] } = await (await database()).query<{ total_loss: string; delivered_count: string }>(
    `SELECT COALESCE(SUM(supplier_cost + refund_fee + refund_failure_fees) FILTER (WHERE status='refunded'),0)::text AS total_loss,
       COUNT(*) FILTER (WHERE status='delivered')::text AS delivered_count
     FROM (
       SELECT status, supplier_cost, refund_fee, refund_failure_fees FROM taskroute_orders
       WHERE pay_to=$1 AND settlement_verified AND status IN ('delivered','refunded')
         AND updated_at >= now() - interval '30 days'
       ORDER BY updated_at DESC, id DESC LIMIT 30
     ) AS recent`, [seller],
  );
  return { totalLoss: BigInt(row.total_loss), deliveredCount: BigInt(row.delivered_count) };
}

async function treasuryObservationTime(db: Pool) {
  const { rows: [{ observedSince }] } = await db.query<{ observedSince: string }>(
    'SELECT clock_timestamp()::text AS "observedSince"',
  );
  return observedSince;
}

export async function treasuryCanQuote(seller: string, price: string, supplierBudget: string,
  operatingCost = sellerJobCost(), refundLoss = 0n, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const db = await database();
  signal?.throwIfAborted();
  const observedSince = await treasuryObservationTime(db);
  const balance = await readSellerBalance(seller, signal);
  signal?.throwIfAborted();
  const committed = await committedTreasury(db, seller, null, observedSince);
  return committed !== null && canAffordOrder(balance, committed.hbar, price, supplierBudget, operatingCost, refundLoss);
}

export async function canFundVouchQuote(seller: string, tokenCost: bigint) {
  const db = await database();
  const observedSince = await treasuryObservationTime(db);
  const balance = await vouchBalance(seller);
  const committed = await committedTreasury(db, seller, null, observedSince);
  return committed !== null && balance >= committed.tokens + tokenCost;
}

type EvmIntent = { buyer: string; proof: string };

export async function reserveCheckout(order: StoredOrder, method: "native" | "evm", intent?: EvmIntent) {
  if (method === "evm" && !intent) return false;
  const db = await database();
  // Setup replays only reuse an existing lease. They need no fresh network balance.
  if (intent) {
    const { rows: [lease] } = await db.query(
      "SELECT 1 FROM taskroute_orders WHERE id=$1 AND status='quoted' AND treasury_method='evm' " +
      "AND treasury_hold_until>now() AND evm_buyer=$2 AND evm_intent_proof=$3", [order.id, intent.buyer, intent.proof],
    );
    if (lease) return true;
  }
  if (await readIntakePaused(db, order.pay_to)) throw new CheckoutPaused();
  const observedSince = await treasuryObservationTime(db);
  const [balance, tokenBalance] = await Promise.all([
    readSellerBalance(order.pay_to),
    order.supplier_provider === "vouch" ? vouchBalance(order.pay_to) : 0n,
  ]);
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
    }
    if (await readIntakePaused(client, order.pay_to)) throw new CheckoutPaused();
    if (intent) {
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
    const committed = await committedTreasury(client, order.pay_to, order.id, observedSince);
    const currentCost = sellerJobCost();
    const quotedCost = BigInt(order.quoted_operating_cost ?? "0");
    const operatingReserve = quotedCost > currentCost ? quotedCost : currentCost;
    const refundLoss = BigInt(order.quoted_refund_loss ?? "0");
    if (committed === null ||
        !canAffordOrder(balance, committed.hbar, order.amount, order.supplier_budget, operatingReserve, refundLoss) ||
        (order.supplier_provider === "vouch" &&
          (!order.supplier_offer_atomic || tokenBalance < committed.tokens + BigInt(order.supplier_offer_atomic)))) {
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

export async function claimPayment(id: string, buyer: string, transaction: string, fingerprint: string, validUntil?: Date) {
  try {
    const result = await (await database()).query<StoredOrder>(
      `UPDATE taskroute_orders SET status='settling',buyer_account=$2,payment_tx=$3,payment_fingerprint=$4,payment_claimed_at=now(),
       native_payment_valid_until=$5::timestamptz,
       native_payment_submissions=CASE WHEN $5::timestamptz IS NOT NULL THEN 0 END,updated_at=now()
       WHERE id=$1 AND status='quoted' AND expires_at>now() AND ($5::timestamptz IS NULL OR $5>now())
       AND treasury_method IS DISTINCT FROM 'evm' AND evm_prepared_at IS NULL RETURNING *`, [id, buyer, transaction, fingerprint, validUntil ?? null],
    );
    return result.rows[0] ?? null;
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return null;
    throw error;
  }
}


// Legacy claims have a NULL attempt count and remain reconcile-only.
export async function beginNativeSubmission(order: StoredOrder) {
  const { rows: [current] } = await (await database()).query<StoredOrder>(
    "UPDATE taskroute_orders SET native_payment_submissions=native_payment_submissions+1," +
    "native_payment_last_submitted_at=clock_timestamp() WHERE id=$1 AND payment_tx=$2 AND payment_fingerprint=$3 " +
    "AND status='settling' AND NOT settlement_verified AND buyer_payment_resolution IS NULL " +
    "AND native_payment_acknowledged_at IS NULL AND native_payment_submissions<2 " +
    "AND native_payment_valid_until>clock_timestamp() AND deadline_at>clock_timestamp() " +
    "AND (native_payment_submissions=0 OR native_payment_last_submitted_at<=clock_timestamp()-interval '15 seconds') RETURNING *",
    [order.id, order.payment_tx, order.payment_fingerprint],
  );
  return current ?? null;
}

export async function acknowledgeNativeSubmission(order: StoredOrder) {
  await (await database()).query(
    "UPDATE taskroute_orders SET native_payment_acknowledged_at=clock_timestamp() WHERE id=$1 AND payment_tx=$2 " +
    "AND payment_fingerprint=$3 AND native_payment_submissions>0 AND native_payment_acknowledged_at IS NULL",
    [order.id, order.payment_tx, order.payment_fingerprint],
  );
}

export async function rejectUnsubmittedNative(order: StoredOrder, reason: string) {
  const { rowCount } = await (await database()).query(
    "WITH rejected AS (UPDATE taskroute_orders SET status='needs_review',buyer_payment_resolution='failed',failure=$4,updated_at=now(), " +
    "task=CASE WHEN supplier_provider='rhizo' OR subcontract_kind IN ('composed_work','composed_scoutbook','composed_independent_scoutbook','mixed_work') THEN '' ELSE task END, " +
    "mixed_lookups=CASE WHEN subcontract_kind='mixed_work' THEN NULL ELSE mixed_lookups END, " +
    "supplier_request_hash=CASE WHEN supplier_provider='rhizo' THEN NULL ELSE supplier_request_hash END " +
    "WHERE id=$1 AND NOT settlement_verified AND treasury_method IS DISTINCT FROM 'evm' AND evm_prepared_at IS NULL " +
    "AND ((status='quoted' AND payment_tx IS NULL) OR " +
    "(status IN ('settling','needs_review') AND buyer_payment_resolution IS DISTINCT FROM 'failed' " +
    "AND payment_tx=$2 AND payment_fingerprint=$3 AND native_payment_submissions=0 " +
    "AND (native_payment_valid_until<=clock_timestamp() OR deadline_at<=clock_timestamp()))) RETURNING id), " +
    "erased AS (UPDATE taskroute_subcontracts s SET input=NULL,request_hash=NULL,label=NULL,input_source=NULL FROM rejected " +
    "WHERE s.order_id=rejected.id AND s.provider IS NOT NULL) SELECT id FROM rejected",
    [order.id, order.payment_tx, order.payment_fingerprint, reason],
  );
  return rowCount === 1;
}

export async function reconcileNativePayment(order: StoredOrder, operatorReview = false, observation?: NativePaymentObservation) {
  if (order.settlement_verified || !["settling", "needs_review"].includes(order.status) ||
      order.buyer_payment_resolution === "failed") return order;
  if (order.native_payment_submissions === 0 &&
      ((order.native_payment_valid_until?.getTime() ?? Infinity) <= Date.now() || order.deadline_at.getTime() <= Date.now())) {
    const rejected = await rejectUnsubmittedNative(order, "The signed payment expired before it was submitted.");
    const current = await findOrder(order.id) ?? order;
    if (rejected || current.buyer_payment_resolution === "failed" || current.settlement_verified) return current;
    order = current;
  }
  if (order.buyer_payment_resolution === "operator_review" && !operatorReview) return order;
  const observed = observation ?? await mirrorPayment(order);
  const windowElapsed = Date.now() - (order.payment_claimed_at ?? order.updated_at).getTime() >= nativeObservationWindowMs;
  if (observed !== "confirmed" && observed !== "failed" && (!windowElapsed || operatorReview)) return order;

  const result = await (await database()).query<StoredOrder>(
    `UPDATE taskroute_orders
     SET status=CASE WHEN $7='confirmed' AND deadline_at>now()
       THEN CASE WHEN subcontract_kind IS NULL THEN 'paid' ELSE 'subcontract_paid' END ELSE 'needs_review' END,
       settlement_verified=$7='confirmed', updated_at=now(),
       buyer_payment_resolution=CASE WHEN $7='confirmed' THEN NULL WHEN $7='failed' THEN 'failed' ELSE 'operator_review' END,
       failure=CASE
         WHEN $7='failed' THEN 'Hedera rejected this payment and no buyer funds moved. This checkout will not be retried.'
         WHEN $7<>'confirmed' THEN 'Hedera has not confirmed this payment. Operator review is required. Do not pay again.'
         WHEN deadline_at<=now() THEN 'Payment was confirmed after the delivery deadline. This order will be reviewed for a refund.'
       END
     WHERE id=$1 AND payment_tx=$2 AND NOT settlement_verified AND status IN ('settling','needs_review')
       AND buyer_account=$3 AND pay_to=$4 AND amount=$5::bigint AND payment_network=$6
       AND (buyer_payment_resolution IS NULL OR ($8::boolean AND buyer_payment_resolution='operator_review'))
     RETURNING *`,
    [order.id, order.payment_tx, order.buyer_account, order.pay_to, order.amount, network, observed, operatorReview],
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
         AND (buyer_payment_resolution IS NULL OR (buyer_payment_resolution='operator_review'
           AND native_payment_submissions=0 AND (native_payment_valid_until<=now() OR deadline_at<=now())))
         AND (payment_checked_at IS NULL OR payment_checked_at < now()-interval '30 seconds')
       ORDER BY payment_checked_at ASC NULLS FIRST, updated_at, id
       FOR UPDATE SKIP LOCKED LIMIT 1
     ) RETURNING *`, [seller],
  );
  return result.rows[0] ?? null;
}

export async function claimPaidOrder(seller: string, supportsRhizo = false) {
  const result = await (await database()).query<StoredOrder>(
    `UPDATE taskroute_orders SET
       status=CASE WHEN subcontract_kind='mixed_work' THEN 'subcontract_fulfilling' ELSE 'fulfilling' END,
       subcontract_claim=CASE WHEN subcontract_kind='mixed_work' THEN $3::uuid END,updated_at=now()
     WHERE id=(SELECT id FROM taskroute_orders WHERE
       ((subcontract_kind IS NULL AND status='paid') OR (subcontract_kind IN ('mixed_work','scoutbook_feed') AND status='subcontract_paid'))
       AND settlement_verified AND pay_to=$1 AND ($2::boolean OR supplier_provider<>'rhizo')
       ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [seller, supportsRhizo, randomUUID()],
  );
  const order = result.rows[0];
  if (!order) return null;
  if (order.deadline_at <= new Date()) {
    await holdSupplierAttempt(order.id, "The delivery deadline expired before the supplier call.", order.subcontract_claim ?? undefined);
    return null;
  }
  return claimedSupplierOrder(order);
}

export function claimedSupplierOrder(order: StoredOrder) {
  return { id: order.id, task: order.task, requestHash: order.supplier_request_hash, marketPlan: order.market_plan ?? null, supplierChoice: order.pair, supplierBudget: order.supplier_budget,
    supplierProvider: order.supplier_provider, supplierOfferAtomic: order.supplier_offer_atomic,
    supplierTransaction: order.supplier_tx ?? undefined, deadlineAt: order.deadline_at,
    mixed: order.subcontract_kind === "mixed_work"
      ? { lookups: order.mixed_lookups ?? [], claim: order.subcontract_claim ?? undefined } : undefined };
}

export async function claimConditionalOrder(seller: string) {
  const claim = randomUUID();
  const { rows: [order] } = await (await database()).query<StoredOrder>(
    "UPDATE taskroute_orders SET status='subcontract_fulfilling',subcontract_claim=$2,updated_at=now() " +
    "WHERE id=(SELECT id FROM taskroute_orders WHERE pay_to=$1 AND subcontract_kind='conditional_market' " +
    "AND settlement_verified AND supplier_tx IS NULL AND refund_tx IS NULL AND (status='subcontract_paid' " +
    "OR (status='subcontract_fulfilling' AND updated_at<now()-interval '90 seconds')) " +
    "ORDER BY updated_at,id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *", [seller, claim],
  );
  return order ? { order, claim } : null;
}

export async function recordConditionalDecision(order: StoredOrder, claim: string, primary: MarketReading) {
  const policy = order.market_plan?.conditionalVerification;
  if (!policy) throw Error("Conditional order is missing its quoted policy.");
  const purchase = meetsThreshold(primary.priceUsd, policy);
  const decision: ConditionalDecision = { primary, branch: purchase ? "purchase" : "skip" };
  const delivery: Delivery = { kind: "text", conditionalOutcome: "no-trigger",
    content: "Kraken reported BTC/USD at $" + primary.priceUsd + ". The quoted threshold condition did not pass." };
  const saved = await (await database()).query(
    "UPDATE taskroute_orders SET conditional_decision=$3::jsonb,updated_at=now(), " +
    "status=CASE WHEN $4::boolean THEN status ELSE 'delivered' END, " +
    "subcontract_claim=CASE WHEN $4::boolean THEN subcontract_claim ELSE NULL END, " +
    "result=CASE WHEN $4::boolean THEN result ELSE $5::jsonb END, " +
    "delivered_at=CASE WHEN $4::boolean THEN delivered_at ELSE clock_timestamp() END " +
    "WHERE id=$1 AND subcontract_claim=$2 AND subcontract_kind='conditional_market' " +
    "AND status='subcontract_fulfilling' AND conditional_decision IS NULL AND supplier_tx IS NULL " +
    "AND refund_tx IS NULL AND settlement_verified AND deadline_at>clock_timestamp()",
    [order.id, claim, JSON.stringify(decision), purchase, JSON.stringify(delivery)],
  );
  return saved.rowCount === 1 ? decision : null;
}

export async function failConditionalOrder(id: string, claim: string, message: string) {
  await (await database()).query("UPDATE taskroute_orders SET status='needs_review',subcontract_claim=NULL,failure=$3,updated_at=now() " +
    "WHERE id=$1 AND subcontract_claim=$2 AND status='subcontract_fulfilling' AND subcontract_kind='conditional_market' " +
    "AND supplier_tx IS NULL AND refund_tx IS NULL", [id, claim, message]);
}

export async function beginSupplierAttempt(id: string, txId: string, amount: string, atomic?: string, claim?: string,
  lookupResults?: MixedLookupResult[]) {
  const result = await (await database()).query(
    `WITH claimed AS (
       UPDATE taskroute_orders SET supplier_tx=$2,supplier_intent=$3,supplier_spend_atomic=$4,
         status='fulfilling',subcontract_claim=NULL,mixed_lookup_results=$7::jsonb,updated_at=now()
       WHERE id=$1 AND supplier_tx IS NULL AND refund_tx IS NULL AND deadline_at>clock_timestamp()+$6::integer*interval '1 millisecond'
         AND (((subcontract_kind IS NULL OR (subcontract_kind='scoutbook_feed' AND supplier_provider='scoutbook' AND pair='SCOUTBOOK'))
             AND status='fulfilling' AND $5::uuid IS NULL AND $7::jsonb IS NULL)
           OR (subcontract_kind='mixed_work' AND status='subcontract_fulfilling' AND subcontract_claim=$5::uuid
             AND CASE WHEN jsonb_typeof(mixed_lookups)='array' AND jsonb_typeof($7::jsonb)='array' THEN
               jsonb_array_length(mixed_lookups) BETWEEN 1 AND 3
               AND jsonb_array_length(mixed_lookups)=jsonb_array_length($7::jsonb)
               AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(mixed_lookups) WITH ORDINALITY AS planned(step, position)
                 WHERE (step->>'kind') IS DISTINCT FROM ($7::jsonb->(planned.position::integer-1)->>'kind')
                   OR ('hedera:testnet') IS DISTINCT FROM ($7::jsonb->(planned.position::integer-1)->>'network')
                   OR (step->>'query') IS DISTINCT FROM ($7::jsonb->(planned.position::integer-1)->>'query')
                   OR (step->>'kind'='exchange-rate' AND COALESCE(
                     ($7::jsonb->(planned.position::integer-1)->>'expiresAt')::timestamptz>clock_timestamp(),false)=false))
               ELSE false END)
           OR (subcontract_kind='conditional_market' AND status='subcontract_fulfilling'
             AND subcontract_claim=$5::uuid AND $7::jsonb IS NULL AND conditional_decision->>'branch'='purchase' AND supplier_provider='oracle7'
             AND (conditional_decision->'primary'->>'observedAt')::timestamptz >= clock_timestamp()-interval '120 seconds'))
         AND $3::bigint>0 AND $3::bigint<=supplier_budget
         AND settlement_verified
         AND ((supplier_provider IN ('oracle7','rhizo','scoutbook') AND $4::bigint IS NULL)
           OR (supplier_provider='vouch' AND $4::bigint>0 AND $4::bigint<=supplier_offer_atomic))
       RETURNING id,supplier_provider
     )
     INSERT INTO taskroute_supplier_attempts (transaction_id,order_id,provider,budgeted_tinybars,token_atomic,status)
     SELECT $2,id,supplier_provider,$3,$4,'pending' FROM claimed`,
    [id, txId, amount, atomic ?? null, claim ?? null, supplierPurchaseTimeoutMs,
      lookupResults ? JSON.stringify(lookupResults) : null],
  );
  return result.rowCount === 1;
}

export async function saveSupplierResult(id: string, transaction: string, result: Delivery) {
  await (await database()).query(
    `UPDATE taskroute_supplier_attempts AS attempt SET
       validated_result=CASE WHEN orders.subcontract_kind = 'mixed_work' THEN
         ($3::jsonb-'lookupResults') || jsonb_build_object('lookupResults', orders.mixed_lookup_results)
       ELSE $3::jsonb END,updated_at=now()
     FROM taskroute_orders AS orders
     WHERE attempt.order_id=$1 AND attempt.transaction_id=$2 AND attempt.status IN ('pending','operator_review')
       AND attempt.validated_result IS NULL AND orders.id=attempt.order_id AND orders.supplier_tx=attempt.transaction_id
       AND orders.status IN ('fulfilling','needs_review') AND orders.settlement_verified AND orders.refund_tx IS NULL
       AND (orders.subcontract_kind IS DISTINCT FROM 'mixed_work' OR
         (orders.mixed_lookup_results IS NOT NULL AND $3::jsonb->>'kind'='text'
           AND (orders.supplier_provider<>'scoutbook' OR (orders.pair='SCOUTBOOK'
             AND jsonb_typeof($3::jsonb->'content')='string' AND btrim($3::jsonb->>'content')<>''
             AND $3::jsonb->'content'=$3::jsonb->'scoutbookSourceText'))))`,
    [id, transaction, JSON.stringify(result)],
  );
}

export async function holdSupplierAttempt(id: string, reason: string, mixedClaim?: string) {
  await (await database()).query(
    `UPDATE taskroute_orders SET status='needs_review',failure=$2,subcontract_claim=NULL,updated_at=now()
     WHERE id=$1 AND (status='fulfilling' OR (status='subcontract_fulfilling' AND subcontract_kind='mixed_work'
       AND subcontract_claim=$3::uuid))`,
    [id, reason, mixedClaim ?? null],
  );
}

export function publicOrderStatus(status: StoredOrder["status"]): OrderStatus {
  if (status === "subcontract_paid") return "paid";
  if (status === "subcontract_fulfilling") return "fulfilling";
  if (status === "subcontract_review") return "needs_review";
  return status;
}

function conditionalOrderReceipt(order: StoredOrder): ConditionalReceipt | undefined {
  const policy = order.market_plan?.conditionalVerification;
  const decision = order.conditional_decision;
  if (!order.settlement_verified || !policy || !decision || order.subcontract_kind !== "conditional_market") return;
  const purchased = BigInt(order.supplier_cost) > 0n;
  const terminal = order.status === "delivered" || order.status === "refunded";
  const spendStatus = decision.branch === "skip" ? "skipped" : purchased ? "purchased"
    : terminal ? "not-purchased" : order.status === "needs_review" || order.status === "refund_pending" ? "under-review" : "pending";
  const fees = BigInt(order.refund_fee) + BigInt(order.refund_failure_fees ?? "0");
  const earned = order.status === "delivered" ? BigInt(order.amount) : 0n;
  return { ...decision, policy, confirmation: order.status === "delivered" ? order.result?.confirmation : undefined,
    outcome: order.status === "delivered" ? order.result?.conditionalOutcome : undefined,
    spendStatus, maximumSupplierTinybars: order.supplier_budget,
    actualSupplierTinybars: terminal || purchased ? order.supplier_cost : null,
    unusedSupplierTinybars: terminal ? (BigInt(order.supplier_budget) - BigInt(order.supplier_cost)).toString() : null,
    sellerFeesTinybars: terminal ? fees.toString() : null,
    contributionBeforeOperatingCostsTinybars: terminal ? (earned - BigInt(order.supplier_cost) - fees).toString() : null,
  };
}

export function buyerOrderView(order: StoredOrder) {
  const delivery = order.settlement_verified && order.status === "delivered" ? order.result ?? undefined : undefined;
  const invalidMixedDelivery = order.subcontract_kind === "mixed_work" && order.status === "delivered" &&
    (delivery?.kind !== "text" || !delivery.content.trim() || !order.supplier_tx || BigInt(order.supplier_cost) <= 0n ||
      !mixedLookupsMatch(order.mixed_lookups, delivery.lookupResults) ||
      !isDeepStrictEqual(delivery.lookupResults, order.mixed_lookup_results));
  const mixedScoutbook = order.subcontract_kind === "mixed_work" &&
    (order.supplier_provider === "scoutbook" || order.pair === "SCOUTBOOK");
  const invalidScoutbookDelivery = (order.subcontract_kind === "scoutbook_feed" || mixedScoutbook) &&
    order.status === "delivered" &&
    (order.pair !== "SCOUTBOOK" || order.supplier_provider !== "scoutbook" || delivery?.kind !== "text" ||
      !delivery.content.trim() || !order.supplier_tx || BigInt(order.supplier_cost) <= 0n ||
      (mixedScoutbook && delivery.scoutbookSourceText !== delivery.content) ||
      BigInt(order.supplier_cost) !== BigInt(order.supplier_intent) || BigInt(order.supplier_cost) > BigInt(order.supplier_budget));
  const independentScoutbook = order.subcontract_kind === "composed_independent_scoutbook";
  const scoutbookComposition = independentScoutbook || order.subcontract_kind === "composed_scoutbook";
  const invalidScoutbookComposition = scoutbookComposition && order.status === "delivered" &&
    (order.pair !== "COMPOSED" || (independentScoutbook ? order.supplier_provider === "vouch" : order.supplier_provider !== "scoutbook") ||
      delivery?.kind !== "text" || typeof delivery.content !== "string" || typeof delivery.scoutbookSourceText !== "string" ||
      !delivery.scoutbookSourceText.trim() || !(delivery.content.includes("\n" + delivery.scoutbookSourceText + "\n\n") ||
        (independentScoutbook && delivery.content.endsWith("\n" + delivery.scoutbookSourceText))) ||
      BigInt(order.supplier_cost) <= 0n || BigInt(order.supplier_cost) > BigInt(order.supplier_budget));
  const invalidDelivery = invalidMixedDelivery || invalidScoutbookDelivery || invalidScoutbookComposition;
  const result = invalidDelivery ? undefined : delivery;
  const snapshot = result?.kind === "text" && (order.supplier_provider === "oracle7" || order.supplier_provider === "vouch") &&
    order.subcontract_kind !== "composed_work" && !scoutbookComposition
    ? marketSnapshotData(result.content) : undefined;
  return {
    id: order.id,
    status: publicOrderStatus(invalidDelivery ? "needs_review" : order.status),
    capabilityId: order.subcontract_kind === "conditional_market" ? conditionalMarketId
      : order.subcontract_kind === "market_brief" ? "market-brief"
      : (order.subcontract_kind === "composed_work" || scoutbookComposition) ? composedWorkId
      : order.subcontract_kind === "mixed_work" ? mixedWorkId
      : order.subcontract_kind === "scoutbook_feed" ? scoutbookFeed.id
      : order.supplier_provider === "rhizo" ? "rhizo-chat" : "market-snapshot",
    ...buyerReceiptDetails(order),
    result,
    marketSnapshot: order.subcontract_kind === "conditional_market" ? undefined : snapshot,
    conditionalPolicy: order.subcontract_kind === "conditional_market" ? order.market_plan?.conditionalVerification : undefined,
    conditionalReceipt: conditionalOrderReceipt(order),
    failure: invalidMixedDelivery ? "The saved mixed-order delivery could not be verified."
      : (invalidScoutbookDelivery || invalidScoutbookComposition) ? "The saved opportunities shortlist could not be verified." : order.failure ?? undefined,
    buyerPaymentResolution: order.buyer_payment_resolution ?? undefined,
    transaction: order.settlement_verified ? order.payment_tx : undefined,
    supplierTransaction: BigInt(order.supplier_cost) > 0n ? order.supplier_tx : undefined,
    refundTransaction: order.status === "refunded" ? order.refund_tx : undefined,
    amountPaid: order.settlement_verified ? order.amount : undefined,
    amountRefunded: order.status === "refunded" ? order.refund_amount : undefined,
  };
}

export function orderView(order: StoredOrder) {
  const buyerView = buyerOrderView(order);
  const income = order.settlement_verified && buyerView.status === "delivered" ? BigInt(order.amount) : 0n;
  const cost = BigInt(order.supplier_cost) + BigInt(order.refund_fee) + BigInt(order.refund_failure_fees ?? "0");
  return {
    ...buyerView,
    ledger: {
      unit: "tinybars",
      income: income.toString(),
      cost: cost.toString(),
      contribution: (income - cost).toString(),
      pendingBuyerPayment: order.settlement_verified && buyerView.status !== "delivered" && buyerView.status !== "refunded" ? order.amount : "0",
      refunded: order.refund_amount,
      refundFee: (BigInt(order.refund_fee) + BigInt(order.refund_failure_fees ?? "0")).toString(),
    },
  };
}

// Lease expiry never clears a recorded payment intent or makes it payable again.
export async function redactExpiredChatQuotes(seller: string) {
  const { rowCount } = await (await database()).query(
    `WITH unused AS (
       SELECT id FROM taskroute_orders WHERE pay_to=$1 AND (supplier_provider='rhizo' OR subcontract_kind IN ('composed_work','composed_scoutbook','composed_independent_scoutbook','mixed_work'))
         AND status='quoted' AND payment_tx IS NULL AND task<>''
         AND expires_at<=statement_timestamp() AND (treasury_method IS DISTINCT FROM 'evm' OR deadline_at<=statement_timestamp())
       ORDER BY expires_at,id LIMIT 200 FOR UPDATE SKIP LOCKED
     ), redacted AS (
       UPDATE taskroute_orders o SET task='',supplier_request_hash=NULL,mixed_lookups=NULL
       FROM unused WHERE o.id=unused.id RETURNING o.id
     ), erased AS (
       UPDATE taskroute_subcontracts s SET input=NULL, request_hash=NULL,label=NULL,input_source=NULL
       FROM redacted WHERE s.order_id=redacted.id AND s.provider IS NOT NULL
     )
     SELECT id FROM redacted`,
    [seller],
  );
  return rowCount ?? 0;
}

// Keep all prepared checkouts and all orders with any payment evidence.
export async function pruneUnusedQuotes(seller: string) {
  const { rowCount } = await (await database()).query(
    `WITH expired AS (
       SELECT o.id FROM taskroute_orders o WHERE o.pay_to=$1 AND o.status='quoted'
         AND o.treasury_method IS NULL AND o.payment_tx IS NULL AND o.buyer_account IS NULL
         AND o.evm_prepared_at IS NULL AND o.evm_intent_proof IS NULL AND NOT o.settlement_verified
         AND o.supplier_tx IS NULL AND o.refund_tx IS NULL
         AND o.expires_at<statement_timestamp()-interval '1 day'
         AND NOT EXISTS (SELECT 1 FROM taskroute_evm_unmatched m WHERE m.order_id=o.id)
       ORDER BY o.expires_at,o.id LIMIT 200 FOR UPDATE SKIP LOCKED
     )
     DELETE FROM taskroute_orders o USING expired WHERE o.id=expired.id`,
    [seller],
  );
  return rowCount ?? 0;
}

export async function recoverStaleFulfillment(seller: string) {
  await (await database()).query(
    `UPDATE taskroute_orders SET status='needs_review',failure=CASE WHEN status='subcontract_paid' THEN
         'The mixed order expired before fulfillment could start. The order will be reviewed for a refund.'
       ELSE 'Fulfillment stopped before delivery. Recorded supplier payments require reconciliation.' END,
       updated_at=now(),subcontract_claim=NULL
     WHERE pay_to=$1 AND settlement_verified
       AND (((status='fulfilling' OR (status='subcontract_fulfilling' AND subcontract_kind='mixed_work'))
         AND updated_at<now()-interval '2 minutes')
        OR (status='subcontract_paid' AND subcontract_kind IN ('mixed_work','scoutbook_feed') AND deadline_at<=now()))`, [seller],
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
         AND NOT EXISTS (SELECT 1 FROM taskroute_supplier_attempts a WHERE a.order_id=taskroute_orders.id
           AND a.subcontract_position IS NOT NULL AND a.status IN ('pending','operator_review'))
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
       AND (supplier_tx IS NULL OR supplier_failed OR (supplier_intent>0 AND supplier_cost=supplier_intent))
       AND NOT EXISTS (SELECT 1 FROM taskroute_supplier_attempts a WHERE a.order_id=taskroute_orders.id
         AND a.subcontract_position IS NOT NULL AND a.status IN ('pending','operator_review'))`,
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
         AND NOT EXISTS (SELECT 1 FROM taskroute_failed_refunds f WHERE f.transaction_id=taskroute_orders.refund_tx)
         AND ((status='refund_pending' AND updated_at<now()-interval '8 seconds')
              OR (status='needs_review' AND updated_at<now()-interval '1 minute'))
       ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING id,buyer_account,amount,refund_tx`, [seller],
  );
  return result.rows[0] ?? null;
}

export async function finishRefundAttempt(id: string, seller: string, transaction: string, fee: string) {
  await (await database()).query(
    `UPDATE taskroute_orders SET status='refunded',refund_amount=amount,refund_fee=$4,failure=NULL,updated_at=now()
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
    `WITH saved AS (
       SELECT (
         SELECT a.validated_result FROM taskroute_supplier_attempts a
         JOIN taskroute_orders o ON o.id=a.order_id
         WHERE a.order_id=$1 AND a.transaction_id=$3 AND (o.subcontract_kind IS DISTINCT FROM 'mixed_work'
           OR (o.mixed_lookup_results IS NOT NULL AND a.validated_result->'lookupResults'=o.mixed_lookup_results
             AND (o.supplier_provider<>'scoutbook' OR (a.provider='scoutbook' AND o.pair='SCOUTBOOK'
               AND a.validated_result->>'kind'='text'
               AND jsonb_typeof(a.validated_result->'content')='string' AND btrim(a.validated_result->>'content')<>''
               AND a.validated_result->'content'=a.validated_result->'scoutbookSourceText'))))
       ) AS result
     ), reconciled AS (
       UPDATE taskroute_orders
       SET supplier_cost=CASE WHEN $4::boolean THEN supplier_intent ELSE 0 END,
         supplier_failed=NOT $4::boolean,updated_at=now(),
         status=CASE WHEN $4::boolean AND saved.result IS NOT NULL AND deadline_at>now()
           THEN 'delivered' ELSE 'needs_review' END,
         result=CASE WHEN $4::boolean AND deadline_at>now() THEN saved.result ELSE NULL END,
         delivered_at=CASE WHEN $4::boolean AND saved.result IS NOT NULL AND deadline_at>now() THEN now() ELSE delivered_at END,
         failure=CASE
           WHEN NOT $4::boolean THEN 'Hedera confirmed the supplier payment failed. This order will be reviewed for a refund.'
           WHEN deadline_at<=now() THEN 'The delivery deadline passed. This order will be reviewed for a refund.'
           WHEN saved.result IS NULL THEN 'Supplier debit confirmed. TaskRoute did not receive a usable result.'
         END
       FROM saved
       WHERE id=$1 AND pay_to=$2 AND supplier_tx=$3 AND supplier_intent>0 AND supplier_cost=0
         AND NOT supplier_failed AND status IN ('fulfilling','needs_review') AND settlement_verified AND refund_tx IS NULL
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
  id: string; seller: string; buyer: string; preparedAddress: string | null; transaction: string; hash: string; proof: string; consensusAt: string;
}) {
  const { id, seller, buyer, preparedAddress, transaction, hash, proof, consensusAt } = payment;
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
        (order.evm_buyer !== preparedAddress || order.evm_intent_proof !== proof))) {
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
    // Consensus determines whether payment met the lease. Fulfillment still needs an open delivery deadline.
    const saved = await client.query<StoredOrder>(
      `UPDATE taskroute_orders SET status=CASE WHEN $5::numeric <= EXTRACT(EPOCH FROM treasury_hold_until)
          AND (evm_prepared_at IS NULL OR $5::numeric >= EXTRACT(EPOCH FROM evm_prepared_at))
          AND deadline_at>now() THEN CASE WHEN subcontract_kind IS NULL THEN 'paid' ELSE 'subcontract_paid' END ELSE 'needs_review' END,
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

