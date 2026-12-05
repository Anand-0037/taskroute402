import { database } from "./orders";
import { maximumRefundFee } from "./treasury";
import { supplierTransactionKey } from "./worker-supplier";

export type FailedRefundEvidence = {
  fee: string;
  consensusTimestamp: string;
  failureCode: string;
};

export async function storeFailedRefund(
  orderId: string, seller: string, transaction: string, evidence: FailedRefundEvidence, replacement?: string,
) {
  if (supplierTransactionKey(transaction) !== transaction || !transaction.startsWith(seller + "-") ||
      (replacement !== undefined && (supplierTransactionKey(replacement) !== replacement ||
        replacement === transaction || !replacement.startsWith(seller + "-")))) return null;
  const client = await (await database()).connect();
  try {
    await client.query("BEGIN");
    const { rows: [order] } = await client.query<{ refund_failure_fees: string }>(
      "SELECT refund_failure_fees FROM taskroute_orders WHERE id=$1 AND pay_to=$2 AND refund_tx=$3 " +
      "AND buyer_account ~ '^0[.]0[.][1-9][0-9]*$' AND buyer_account<>pay_to AND buyer_account<>fee_payer " +
      "AND settlement_verified AND payment_tx IS NOT NULL AND payment_network='hedera:testnet' " +
      "AND refund_amount=0 AND status IN ('refund_pending','needs_review') " +
      "AND (supplier_tx IS NULL OR supplier_failed OR (supplier_intent>0 AND supplier_cost=supplier_intent)) " +
      "FOR UPDATE", [orderId, seller, transaction],
    );
    if (!order) {
      await client.query("ROLLBACK");
      return null;
    }
    const { rows: [prior] } = await client.query<{
      order_id: string; fee: string; consensus_at: string; failure_code: string; replacement_tx: string | null;
    }>(
      "SELECT order_id,fee,consensus_at,failure_code,replacement_tx FROM taskroute_failed_refunds WHERE transaction_id=$1",
      [transaction],
    );
    if (prior && (prior.order_id !== orderId || prior.fee !== evidence.fee || prior.consensus_at !== evidence.consensusTimestamp ||
        prior.failure_code !== evidence.failureCode || prior.replacement_tx !== null)) {
      await client.query("ROLLBACK");
      return null;
    }
    const spent = BigInt(order.refund_failure_fees) + (prior ? 0n : BigInt(evidence.fee));
    const available = maximumRefundFee > spent ? maximumRefundFee - spent : 0n;
    if (replacement) {
      const alreadyReplaced = await client.query(
        "SELECT 1 FROM taskroute_failed_refunds WHERE order_id=$1 AND replacement_tx IS NOT NULL", [orderId],
      );
      if (!available || alreadyReplaced.rowCount) {
        await client.query("ROLLBACK");
        return null;
      }
    }
    if (!prior) {
      await client.query(
        "INSERT INTO taskroute_failed_refunds (transaction_id,order_id,fee,consensus_at,failure_code) VALUES ($1,$2,$3,$4,$5)",
        [transaction, orderId, evidence.fee, evidence.consensusTimestamp, evidence.failureCode],
      );
    }
    if (replacement) {
      await client.query("UPDATE taskroute_failed_refunds SET replacement_tx=$2 WHERE transaction_id=$1",
        [transaction, replacement]);
    }
    await client.query(
      "UPDATE taskroute_orders SET status=$2, refund_tx=$3, refund_failure_fees=$4, failure=$5, updated_at=now() WHERE id=$1",
      [orderId, replacement ? "refund_pending" : "needs_review", replacement ?? transaction, spent.toString(),
        replacement ? null : "Hedera confirmed this refund failed without moving principal. An operator can review the recorded transaction."],
    );
    await client.query("COMMIT");
    return { availableFee: available };
  } catch (error) {
    await client.query("ROLLBACK");
    if ((error as { code?: string }).code === "23505") return null;
    throw error;
  } finally {
    client.release();
  }
}
