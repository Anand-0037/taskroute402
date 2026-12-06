import { randomUUID } from "node:crypto";
import { scoutbookStepInput, type ComposedPaidStep } from "../lib/composed-work";
import { database, type Delivery } from "./orders";
import { supplierPurchaseTimeoutMs } from "./worker-timing";

export type BriefStep = {
  id: string; claim: string; pair: string; position: 1 | 2; budget: string; snapshot: string | null; deadline_at: Date;
  kind: "market_brief" | "composed_work" | "composed_scoutbook" | "composed_independent_scoutbook"; provider: ComposedPaidStep["provider"]; input: string | null;
  request_hash: string | null; label: string | null; input_source: ComposedPaidStep["inputSource"] | null;
  prior_text: string | null; dependent_template: string | null; dependent_request_hash: string | null;
};

export type BriefReconciliation = {
  id: string; transaction: string; position: 1 | 2; amount: string; provider: ComposedPaidStep["provider"];
};

const stepProvider = "COALESCE(s.provider, CASE WHEN s.position=1 THEN 'oracle7' ELSE 'rhizo' END)";
const briefKinds = "('market_brief','composed_work','composed_scoutbook','composed_independent_scoutbook')";
const scoutbookBriefKinds = "('composed_scoutbook','composed_independent_scoutbook')";
const priorTextProvider = "((o.subcontract_kind='composed_work' AND snapshot.provider='rhizo') OR " +
  "(o.subcontract_kind='composed_scoutbook' AND snapshot.provider='scoutbook'))";
// Older workers reserve needs_review orders but only reconcile subcontracts in subcontract_review.
const waitingBrief = "((o.status='subcontract_review' AND o.subcontract_kind IN ('market_brief','composed_work')) OR " +
  "(o.status='needs_review' AND o.subcontract_kind IN " + scoutbookBriefKinds + "))";

export async function recoverExpiredBriefs(seller: string) {
  await (await database()).query(
    "UPDATE taskroute_orders o SET status=CASE WHEN EXISTS (" +
    "SELECT 1 FROM taskroute_subcontracts s JOIN taskroute_supplier_attempts a ON a.transaction_id=s.transaction_id " +
    "WHERE s.order_id=o.id AND a.status IN ('pending','operator_review')) " +
    "THEN CASE WHEN o.subcontract_kind IN " + scoutbookBriefKinds + " THEN 'needs_review' ELSE 'subcontract_review' END " +
    "WHEN o.deadline_at>clock_timestamp() THEN 'subcontract_paid' ELSE 'needs_review' END," +
    "subcontract_claim=NULL,failure='A multi-step order was interrupted. TaskRoute is checking the saved supplier work.',updated_at=now() " +
    "WHERE o.id IN (SELECT id FROM taskroute_orders WHERE pay_to=$1 AND subcontract_kind IN " + briefKinds + " " +
    "AND settlement_verified AND ((status='subcontract_fulfilling' AND updated_at<now()-interval '3 minutes') " +
    "OR (status='subcontract_paid' AND deadline_at<=clock_timestamp())) " +
    "ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 30)", [seller],
  );
}

export async function claimBriefStep(seller: string, supportsRhizo = true) {
  const { rows } = await (await database()).query<BriefStep>(
    "WITH candidate AS (SELECT o.id,s.position,s.budget_tinybars AS budget,input.validated_result->>'content' AS snapshot," +
      "s.input,s.request_hash,s.label,s.input_source," +
      "CASE WHEN s.input_source='prior_text' AND " + priorTextProvider + " AND input.provider=snapshot.provider AND input.status='confirmed' " +
      "AND input.validated_result->>'kind'='text' AND jsonb_typeof(input.validated_result->'content')='string' " +
      "THEN input.validated_result->>'content' END AS prior_text," +
      "dependent_step.input AS dependent_template,dependent_step.request_hash AS dependent_request_hash," +
      "CASE WHEN o.subcontract_kind IN ('composed_work','composed_scoutbook','composed_independent_scoutbook') THEN s.provider ELSE " +
      stepProvider + " END AS provider " +
      "FROM taskroute_orders o JOIN taskroute_subcontracts s ON s.order_id=o.id " +
      "LEFT JOIN taskroute_subcontracts snapshot ON snapshot.order_id=o.id AND snapshot.position=1 " +
      "LEFT JOIN taskroute_supplier_attempts input ON input.transaction_id=snapshot.transaction_id " +
      "AND input.order_id=o.id AND input.subcontract_position=1 " +
      "LEFT JOIN taskroute_subcontracts dependent_step ON s.position=1 AND dependent_step.order_id=o.id " +
      "AND dependent_step.position=2 AND dependent_step.input_source='prior_text' " +
      "WHERE o.pay_to=$1 AND o.subcontract_kind IN " + briefKinds + " AND o.status='subcontract_paid' " +
      "AND o.settlement_verified AND o.deadline_at>clock_timestamp() AND s.transaction_id IS NULL " +
      "AND ($3::boolean OR (o.subcontract_kind='composed_independent_scoutbook' AND o.composed_requires_rhizo IS FALSE " +
      "AND NOT EXISTS (SELECT 1 FROM taskroute_subcontracts rhizo WHERE rhizo.order_id=o.id AND rhizo.provider='rhizo'))) " +
      "AND (s.position=1 OR (input.status='confirmed' AND input.validated_result IS NOT NULL)) " +
      "ORDER BY o.updated_at,o.id,s.position FOR UPDATE OF o SKIP LOCKED LIMIT 1) " +
    "UPDATE taskroute_orders o SET status='subcontract_fulfilling',subcontract_claim=$2,failure=NULL,updated_at=now() " +
    "FROM candidate c WHERE o.id=c.id RETURNING o.id,o.pair,o.subcontract_claim AS claim,c.position,c.budget,c.snapshot," +
      "o.deadline_at,o.subcontract_kind AS kind,c.provider,c.input,c.request_hash,c.label,c.input_source,c.prior_text," +
      "c.dependent_template,c.dependent_request_hash",
    [seller, randomUUID(), supportsRhizo],
  );
  return rows[0] ?? null;
}

export async function beginBriefPayment(step: BriefStep, seller: string, transaction: string, amount: string) {
  const { rowCount } = await (await database()).query(
    "WITH locked_order AS (UPDATE taskroute_orders SET updated_at=now() WHERE id=$1 AND pay_to=$2 " +
      "AND status='subcontract_fulfilling' AND settlement_verified AND deadline_at>clock_timestamp()+$7::integer*interval '1 millisecond' " +
      "AND subcontract_kind IN " + briefKinds + " AND subcontract_claim=$3 AND refund_tx IS NULL " +
      "RETURNING id,pair,supplier_provider,subcontract_kind), " +
    "authorized AS (INSERT INTO taskroute_supplier_attempts (transaction_id,order_id,provider,budgeted_tinybars,status,subcontract_position) " +
      "SELECT $5,o.id," + stepProvider + ",$6::bigint,'pending',s.position " +
      "FROM locked_order o JOIN taskroute_subcontracts s ON s.order_id=o.id AND s.position=$4::smallint " +
      "WHERE s.transaction_id IS NULL AND (o.subcontract_kind='market_brief' OR s.provider IS NOT NULL) AND " + stepProvider + "=$8 " +
      "AND s.input_source IS NOT DISTINCT FROM $9::text AND s.request_hash IS NOT DISTINCT FROM $10::text " +
      "AND s.input IS NOT DISTINCT FROM $11::text AND $6::bigint BETWEEN 1 AND s.budget_tinybars " +
      "AND ((o.subcontract_kind NOT IN " + scoutbookBriefKinds + " AND s.provider IS DISTINCT FROM 'scoutbook') OR " +
      "(o.subcontract_kind='composed_scoutbook' AND o.pair='COMPOSED' AND o.supplier_provider='scoutbook' AND (" +
      "(s.position=1 AND s.provider='scoutbook' AND s.input=$13::text AND s.input_source IS NULL AND s.request_hash IS NULL AND EXISTS (" +
      "SELECT 1 FROM taskroute_subcontracts dependent WHERE dependent.order_id=o.id AND dependent.position=2 " +
      "AND dependent.provider='rhizo' AND dependent.input_source='prior_text' " +
      "AND dependent.input=$14::text AND dependent.request_hash=$15::text)) OR " +
      "(s.position=2 AND s.provider='rhizo' AND s.input_source='prior_text' AND s.request_hash IS NOT NULL))) OR " +
      "(o.subcontract_kind='composed_independent_scoutbook' AND o.pair='COMPOSED' AND s.input_source IS NULL AND (" +
      "(s.provider='scoutbook' AND s.input=$13::text AND s.request_hash IS NULL) OR " +
      "(s.provider='oracle7' AND s.request_hash IS NULL) OR (s.provider='rhizo' AND s.request_hash IS NOT NULL)) AND EXISTS (" +
      "SELECT 1 FROM taskroute_subcontracts peer WHERE peer.order_id=o.id AND peer.position<>s.position AND peer.input_source IS NULL " +
      "AND ((s.provider='scoutbook' AND peer.provider IN ('oracle7','rhizo')) OR (s.provider<>'scoutbook' AND peer.provider='scoutbook')) " +
      "AND CASE WHEN s.position=1 THEN s.provider ELSE peer.provider END=o.supplier_provider))) " +
      "AND (s.position=1 OR EXISTS (" +
      "SELECT 1 FROM taskroute_subcontracts snapshot JOIN taskroute_supplier_attempts a ON a.transaction_id=snapshot.transaction_id " +
      "AND a.order_id=o.id AND a.subcontract_position=1 " +
      "WHERE snapshot.order_id=o.id AND snapshot.position=1 AND a.status='confirmed' AND a.validated_result IS NOT NULL " +
      "AND (s.input_source IS NULL OR (s.input_source='prior_text' AND s.provider='rhizo' AND " + priorTextProvider +
      " AND a.provider=snapshot.provider AND a.validated_result->>'kind'='text' " +
      "AND jsonb_typeof(a.validated_result->'content')='string' AND a.validated_result->>'content'=$12::text)))) " +
      "ON CONFLICT DO NOTHING RETURNING transaction_id,order_id) " +
    "UPDATE taskroute_subcontracts s SET transaction_id=a.transaction_id FROM authorized a " +
    "WHERE s.order_id=a.order_id AND s.position=$4::smallint",
    [step.id, seller, step.claim, step.position, transaction, amount, supplierPurchaseTimeoutMs, step.provider,
      step.input_source, step.request_hash, step.input, step.prior_text,
      scoutbookStepInput, step.dependent_template, step.dependent_request_hash],
  );
  return rowCount === 1;
}

export async function saveBriefOutput(step: BriefStep, transaction: string, content: string) {
  const result: Delivery = { kind: "text", content };
  await (await database()).query(
    "UPDATE taskroute_supplier_attempts a SET validated_result=$4::jsonb,updated_at=now() " +
    "FROM taskroute_subcontracts s WHERE a.transaction_id=$3 AND a.transaction_id=s.transaction_id AND a.order_id=$1 " +
    "AND s.position=$2 AND s.order_id=$1 AND a.subcontract_position=s.position AND a.provider=$5 " +
    "AND a.status='pending' AND a.validated_result IS NULL",
    [step.id, step.position, transaction, JSON.stringify(result), step.provider],
  );
}

export async function parkBriefStep(step: BriefStep, reason: string) {
  await (await database()).query(
    "UPDATE taskroute_orders o SET status=CASE WHEN EXISTS (" +
      "SELECT 1 FROM taskroute_subcontracts s JOIN taskroute_supplier_attempts a ON a.transaction_id=s.transaction_id " +
      "WHERE s.order_id=o.id AND a.status IN ('pending','operator_review')) AND o.subcontract_kind NOT IN " + scoutbookBriefKinds + " " +
      "THEN 'subcontract_review' ELSE 'needs_review' END, " +
    "subcontract_claim=NULL,failure=$3,updated_at=now() WHERE o.id=$1 AND o.subcontract_claim=$2 AND o.status='subcontract_fulfilling'",
    [step.id, step.claim, reason],
  );
}

export async function claimBriefReconciliation(seller: string) {
  const { rows } = await (await database()).query<BriefReconciliation>(
    "WITH candidate AS (SELECT s.order_id,s.position,s.transaction_id,a.budgeted_tinybars AS amount," + stepProvider + " AS provider " +
    "FROM taskroute_subcontracts s JOIN taskroute_supplier_attempts a ON a.transaction_id=s.transaction_id " +
    "JOIN taskroute_orders o ON o.id=s.order_id WHERE o.pay_to=$1 AND " + waitingBrief + " AND a.provider=" + stepProvider + " " +
    "AND a.status='pending' AND s.probe_count<12 AND (s.checked_at IS NULL OR s.checked_at<now()-interval '30 seconds') " +
    "ORDER BY s.checked_at NULLS FIRST,o.updated_at FOR UPDATE OF s SKIP LOCKED LIMIT 1) " +
    "UPDATE taskroute_subcontracts s SET checked_at=now(),probe_count=probe_count+1 FROM candidate c " +
    'WHERE s.order_id=c.order_id AND s.position=c.position RETURNING s.order_id AS id,s.transaction_id AS transaction,s.position,c.amount,c.provider',
    [seller],
  );
  return rows[0] ?? null;
}

export async function recordBriefSettlement(seller: string, id: string, transaction: string, confirmed: boolean) {
  const db = await database();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows: [order] } = await client.query<{ status: string }>(
      "SELECT status FROM taskroute_orders o WHERE id=$1 AND pay_to=$2 AND subcontract_kind IN " + briefKinds + " " +
      "AND (o.status='subcontract_fulfilling' OR " + waitingBrief + ") AND settlement_verified AND refund_tx IS NULL FOR UPDATE", [id, seller],
    );
    if (order) {
      const attempt = await client.query<{ position: number; valid: boolean }>(
        "UPDATE taskroute_supplier_attempts a SET status=$3,updated_at=now() FROM taskroute_subcontracts s " +
        "WHERE s.order_id=$1 AND s.transaction_id=$2 AND a.transaction_id=s.transaction_id AND a.order_id=s.order_id " +
        "AND a.subcontract_position=s.position AND a.status='pending' AND a.provider=" + stepProvider +
        " RETURNING s.position,COALESCE(a.validated_result->>'kind'='text' AND " +
        "jsonb_typeof(a.validated_result->'content')='string' AND btrim(a.validated_result->>'content')<>'',false) AS valid",
        [id, transaction, confirmed ? "confirmed" : "failed"],
      );
      const match = attempt.rows[0];
      if (match) {
        await client.query(
          "WITH costs AS (SELECT COALESCE(SUM(a.budgeted_tinybars) FILTER (WHERE a.status='confirmed'),0) AS paid," +
          " count(*) FILTER (WHERE a.status='confirmed' AND a.validated_result->>'kind'='text' " +
          "AND jsonb_typeof(a.validated_result->'content')='string' AND btrim(a.validated_result->>'content')<>'') AS complete," +
          " max(a.validated_result->>'content') FILTER (WHERE s.position=1 AND a.status='confirmed') AS snapshot," +
          " max(a.validated_result->>'content') FILTER (WHERE s.position=2 AND a.status='confirmed') AS brief," +
          " max(a.validated_result->>'content') FILTER (WHERE s.provider='scoutbook' AND a.provider='scoutbook' " +
          "AND a.order_id=s.order_id AND a.subcontract_position=s.position AND a.status='confirmed') AS scoutbook_source," +
          " string_agg(s.label || E'\\n' || (a.validated_result->>'content'), E'\\n\\n' ORDER BY s.position) FILTER " +
          "(WHERE a.status='confirmed') AS combined " +
          "FROM taskroute_subcontracts s LEFT JOIN taskroute_supplier_attempts a ON a.transaction_id=s.transaction_id WHERE s.order_id=$1)," +
          "outcome AS (SELECT costs.*,CASE WHEN $2::boolean AND o.deadline_at>clock_timestamp() " +
          "THEN CASE WHEN costs.complete=2 THEN 'delivered' WHEN $3::smallint=1 AND costs.complete=1 THEN 'subcontract_paid' " +
          "ELSE 'needs_review' END ELSE 'needs_review' END AS next FROM taskroute_orders o CROSS JOIN costs WHERE o.id=$1) " +
          "UPDATE taskroute_orders o SET status=outcome.next,supplier_cost=outcome.paid,subcontract_claim=NULL," +
          "result=CASE WHEN outcome.next='delivered' AND o.subcontract_kind IN " + scoutbookBriefKinds + " THEN " +
          "jsonb_build_object('kind','text','content',outcome.combined,'scoutbookSourceText',outcome.scoutbook_source) " +
          "WHEN outcome.next='delivered' THEN jsonb_build_object('kind','text','content'," +
          "CASE WHEN o.subcontract_kind='composed_work' THEN outcome.combined ELSE " +
          "outcome.snapshot || E'\\n\\nAI explanation (Rhizo): ' || outcome.brief END) ELSE o.result END," +
          "delivered_at=CASE WHEN outcome.next='delivered' THEN clock_timestamp() ELSE o.delivered_at END," +
          "failure=CASE WHEN outcome.next='needs_review' THEN 'The complete order could not be delivered. The order is eligible for refund review.' END," +
          "updated_at=now() FROM outcome WHERE o.id=$1",
          [id, confirmed && match.valid, match.position],
        );
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listBriefReviews(seller: string, id?: string) {
  const { rows } = await (await database()).query<BriefReconciliation>(
    "SELECT s.order_id AS id,s.position,s.transaction_id AS transaction,a.budgeted_tinybars AS amount," + stepProvider + " AS provider " +
    "FROM taskroute_subcontracts s JOIN taskroute_supplier_attempts a ON a.transaction_id=s.transaction_id " +
    "JOIN taskroute_orders o ON o.id=s.order_id WHERE o.pay_to=$1 AND " + waitingBrief + " AND a.provider=" + stepProvider + " " +
    "AND a.status='pending' AND ($2::uuid IS NULL OR s.order_id=$2) ORDER BY s.checked_at NULLS FIRST LIMIT 100",
    [seller, id ?? null],
  );
  return rows;
}

export async function readBriefSteps(id: string) {
  const { rows } = await (await database()).query<{
    position: 1 | 2; budget: string; status: string; amount: string | null; transaction: string | null;
    provider: ComposedPaidStep["provider"] | null; label: string | null; inputSource: ComposedPaidStep["inputSource"] | null;
  }>(
    "SELECT s.position,s.budget_tinybars AS budget,COALESCE(a.status,'queued') AS status," +
    "CASE WHEN a.status='confirmed' THEN a.budgeted_tinybars END AS amount," +
    "CASE WHEN a.status='confirmed' THEN a.transaction_id END AS transaction,s.provider,s.label,s.input_source AS \"inputSource\" " +
    "FROM taskroute_subcontracts s LEFT JOIN taskroute_supplier_attempts a ON a.transaction_id=s.transaction_id " +
    "WHERE s.order_id=$1 ORDER BY s.position", [id],
  );
  return rows.map(({ provider, label, inputSource, ...step }) => ({
    ...step, ...(provider && { provider }), ...(label && { label }), ...(inputSource && { inputSource }),
  }));
}

