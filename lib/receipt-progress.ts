type ReceiptEvidence = {
  status: string;
  capabilityId?: string;
  transaction?: string;
  amountPaid?: string;
  supplierTransaction?: string;
  conditionalReceipt?: { spendStatus: string };
  supplierDebit?: { amountAtomic: string };
  subcontractSteps?: ReadonlyArray<{ position: number; status: string; amount: string | null; transaction: string | null }>;
  result?: { content: string };
};

const positive = (amount: string | undefined | null) => !!amount && /^[1-9]\d*$/.test(amount);

// These are the protected buyer-order view's confirmed amounts, never quotes or wallet intents.
export function receiptProgress(order: ReceiptEvidence) {
  const buyerPaid = !!order.transaction && positive(order.amountPaid);
  const steps = order.subcontractSteps ?? [];
  const composite = order.capabilityId === "market-brief" || steps.length > 0;
  const confirmed = steps.filter(step => step.status === "confirmed" && step.transaction && positive(step.amount));
  const distinctPayments = new Set(confirmed.map(step => step.transaction)).size;
  const suppliersPaid = composite
    ? steps.length === 2 && [1, 2].every(position => confirmed.some(step => step.position === position)) && distinctPayments === 2
    : !!order.supplierTransaction && positive(order.supplierDebit?.amountAtomic);
  const skipped = order.conditionalReceipt?.spendStatus === "skipped";
  const delivered = order.status === "delivered" && !!order.result?.content.trim();
  return [
    { label: "Buyer payment", complete: buyerPaid, detail: buyerPaid ? "Buyer paid" : "No confirmed payment" },
    { label: composite ? "Supplier payments" : "Supplier payment", complete: suppliersPaid || skipped,
      detail: skipped ? "Purchase skipped" : suppliersPaid ? (composite ? "Both suppliers paid" : "Supplier paid")
        : composite && distinctPayments === 1 ? "One of two payments confirmed" : "No complete payment record" },
    { label: "Delivery", complete: delivered, detail: delivered ? "Result delivered" :
      order.status === "refunded" ? "Order refunded" : order.status === "refund_pending" ? "Refund pending" :
      order.status === "needs_review" ? "Under review" : "No recorded delivery" },
  ];
}
