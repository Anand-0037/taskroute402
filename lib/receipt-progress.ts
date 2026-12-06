import { mixedWorkId, type MixedLookupResult } from "./mixed-work";

type ReceiptEvidence = {
  status: string;
  capabilityId?: string;
  transaction?: string;
  amountPaid?: string;
  supplierTransaction?: string;
  conditionalReceipt?: { spendStatus: string };
  supplierDebit?: { amountAtomic: string };
  subcontractSteps?: ReadonlyArray<{ position: number; status: string; amount: string | null; transaction: string | null }>;
  expectedLookupCount?: number;
  result?: { content: string; lookupResults?: ReadonlyArray<MixedLookupResult> };
};

const positive = (amount: string | undefined | null) => !!amount && /^[1-9]\d*$/.test(amount);
function normalizedReference(reference?: string): string | undefined {
  const match = /^(0\.0\.\d+)[@-](\d+)[.-](\d{1,9})$/.exec(reference ?? "");
  return match ? match[1] + "-" + match[2] + "-" + match[3].padStart(9, "0") : undefined;
}

// These are the protected buyer-order view's confirmed amounts, never quotes or wallet intents.
export function receiptProgress(order: ReceiptEvidence) {
  const buyerPaid = !!order.transaction && positive(order.amountPaid);
  const steps = order.subcontractSteps ?? [];
  const composed = order.capabilityId === "composed-work";
  const mixed = order.capabilityId === mixedWorkId;
  const composite = composed || order.capabilityId === "market-brief" || steps.length > 0;
  const mixedBuyerReference = mixed ? normalizedReference(order.transaction) : undefined;
  const mixedSupplierReference = mixed ? normalizedReference(order.supplierTransaction) : undefined;
  const confirmed = steps.filter(step => step.status === "confirmed" && step.transaction && positive(step.amount));
  const distinctPayments = new Set(confirmed.map(step => step.transaction)
    .filter(transaction => !composed || transaction !== order.transaction)).size;
  const suppliersPaid = composite
    ? (!composed || buyerPaid) && steps.length === 2 && distinctPayments === 2 &&
      [1, 2].every(position => confirmed.some(step => step.position === position))
    : !!order.supplierTransaction && positive(order.supplierDebit?.amountAtomic) && (!mixed ||
      (buyerPaid && !!mixedBuyerReference && !!mixedSupplierReference && mixedSupplierReference !== mixedBuyerReference));
  const skipped = order.conditionalReceipt?.spendStatus === "skipped";
  const lookupResults = order.result?.lookupResults;
  const completeMixedResult = buyerPaid && suppliersPaid && Array.isArray(lookupResults) && lookupResults.length > 0 &&
    lookupResults.length === order.expectedLookupCount;
  const delivered = order.status === "delivered" && !!order.result?.content.trim() && (!mixed || completeMixedResult);
  return [
    { label: "Buyer payment", complete: buyerPaid, detail: buyerPaid ? "Buyer paid" : "No confirmed payment" },
    { label: composite ? "Supplier payments" : "Supplier payment", complete: suppliersPaid || skipped,
      detail: skipped ? "Purchase skipped" : suppliersPaid ? (composed ? "Both supplier payments confirmed" : composite ? "Both suppliers paid" : "Supplier paid")
        : composite && distinctPayments === 1 ? "One of two payments confirmed" : "No complete payment record" },
    { label: "Delivery", complete: delivered, detail: delivered ? "Result delivered" :
      order.status === "refunded" ? "Order refunded" : order.status === "refund_pending" ? "Refund pending" :
      order.status === "needs_review" ? "Under review" :
      mixed && order.status === "delivered" ? "Delivery evidence is incomplete" : "No recorded delivery" },
  ];
}
