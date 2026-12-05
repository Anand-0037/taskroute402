import { rhizoPayTo } from "./rhizo";
import type { StoredOrder } from "./orders";
import { mirrorAccountNet, mirrorTransferAmount, supplierPayTo, supplierTransactionKey } from "./worker-supplier";
import { refundReceipt } from "./refunds";
import { vouchAsset, vouchTransferMatches } from "./vouch";

export type LedgerOrder = Pick<StoredOrder,
  "id" | "pair" | "status" | "amount" | "pay_to" | "buyer_account" | "payment_tx" | "settlement_verified" |
  "supplier_tx" | "supplier_intent" | "supplier_cost" | "refund_tx" | "refund_amount" | "refund_fee" | "updated_at"> &
  Partial<Pick<StoredOrder,"supplier_provider" | "supplier_spend_atomic">>;
export type Counterparty = "builder-controlled" | "independent-attested" | "unclassified";
type TransactionRole = "buyer" | "supplier" | "refund";
const roles = ["buyer", "supplier", "refund"] as const;
type Evidence = {
  transactionId: string; consensusTimestamp: string; result: string;
  name: string; transfers: unknown[]; chargedFee: bigint | null; payload: unknown;
  duplicateFees: { consensusTimestamp: string; fee: bigint | null }[];
};

function transactionFor(order: LedgerOrder, role: TransactionRole) {
  return role === "buyer" ? order.payment_tx : role === "supplier" ? order.supplier_tx : order.refund_tx;
}

export function toNanos(time: Date) {
  return BigInt(time.getTime()) * 1_000_000n;
}

export function transactionStartsBefore(reference: string, end: Date) {
  const key = supplierTransactionKey(reference);
  return key !== null && BigInt(key.split("-")[1]) * 1_000_000_000n < toNanos(end);
}

function chargedFee(value: unknown) {
  const fee = mirrorTransferAmount(value);
  return fee !== null && fee >= 0n ? fee : null;
}

export function readEvidence(reference: string, payload: unknown): Evidence | null {
  const transactionId = supplierTransactionKey(reference);
  const rows = (payload as { transactions?: unknown } | null)?.transactions;
  if (!transactionId || !Array.isArray(rows)) return null;
  // Duplicate transactions may still carry a fee. Only a unique non-duplicate row can prove principal.
  const primary = rows.filter((row) => row && typeof row.transaction_id === "string" &&
    supplierTransactionKey(row.transaction_id) === transactionId && row.scheduled !== true &&
    Number(row.nonce ?? 0) === 0 && typeof row.result === "string" && typeof row.consensus_timestamp === "string" &&
    /^\d{9,12}\.\d{9}$/.test(row.consensus_timestamp));
  const executed = primary.filter(row => row.result !== "DUPLICATE_TRANSACTION");
  if (executed.length !== 1) return null;
  const row = executed[0];
  return {
    transactionId, consensusTimestamp: row.consensus_timestamp, result: row.result,
    name: row.name, transfers: Array.isArray(row.transfers) ? row.transfers : [],
    chargedFee: chargedFee(row.charged_tx_fee), payload,
    duplicateFees: primary.filter(row => row.result === "DUPLICATE_TRANSACTION").map(row => ({
      consensusTimestamp: row.consensus_timestamp, fee: chargedFee(row.charged_tx_fee),
    })),
  };
}

export async function fetchOrderEvidence(orders: LedgerOrder[], end: Date) {
  const references = [...new Set(orders.flatMap(order => roles.map(role => transactionFor(order, role)))
    .filter((ref): ref is string => ref !== null && transactionStartsBefore(ref, end)))];
  const evidence = new Map<string, Evidence | null>();
  // Limit concurrent requests to the read-only public Mirror Node.
  for (let index = 0; index < references.length; index += 4) {
    const batch = await Promise.all(references.slice(index, index + 4).map(async (reference) => {
      const url = "https://testnet.mirrornode.hedera.com/api/v1/transactions/" + supplierTransactionKey(reference);
      try {
        const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(6500) });
        return [reference, response.ok ? readEvidence(reference, await response.json()) : null] as const;
      } catch {
        return [reference, null] as const;
      }
    }));
    for (const [reference, record] of batch) evidence.set(reference, record);
  }
  return evidence;
}

function principal(order: LedgerOrder, role: TransactionRole, record: Evidence) {
  if (record.result !== "SUCCESS") return 0n;
  const paid = BigInt(order.amount);
  const sellerNet = mirrorAccountNet(record.transfers, order.pay_to);
  const buyerNet = order.buyer_account ? mirrorAccountNet(record.transfers, order.buyer_account) : null;
  if (role === "buyer") {
    const native = record.name === "CRYPTOTRANSFER" && buyerNet === -paid;
    const evm = record.name === "ETHEREUMTRANSACTION" && order.settlement_verified && buyerNet !== null && buyerNet <= -paid;
    return (native || evm) && sellerNet === paid ? paid : null;
  }
  if (role === "supplier") {
    if (order.supplier_provider === "vouch") {
      return order.supplier_spend_atomic && vouchTransferMatches(record.payload,
        record.transactionId, order.pay_to, order.supplier_spend_atomic) ? 0n : null;
    }
    const amount = BigInt(order.supplier_intent);
    return amount > 0n && record.name === "CRYPTOTRANSFER" && sellerNet === -amount &&
      mirrorAccountNet(record.transfers, order.supplier_provider === "rhizo" ? rhizoPayTo : supplierPayTo) === amount ? amount : null;
  }
  if (!order.buyer_account) return null;
  return refundReceipt(record.payload, record.transactionId, order.pay_to, order.buyer_account, order.amount)
    .status === "confirmed" ? paid : null;
}

function consensusNanos({ consensusTimestamp }: { consensusTimestamp: string }) {
  return BigInt(consensusTimestamp.replace(".", ""));
}

export function summarizeDemoLedger(
  orders: LedgerOrder[], evidence: Map<string, Evidence | null>, from: Date, to: Date,
  counterparties: Map<string, Counterparty>,
) {
  const fromNanos = toNanos(from);
  const toNanosBound = toNanos(to);
  const totals = {
    buyerPayments: 0n, recognizedTestnetReceipts: 0n, builderControlledTestnetReceipts: 0n,
    independentAttestedTestnetReceipts: 0n, unclassifiedTestnetReceipts: 0n,
    supplierDebits: 0n, supplierDebitsWithoutDeliveryAsOfExport: 0n, refundPrincipal: 0n,
    buyerPaymentsInPeriodAwaitingDeliveryOrRefundAsOfExport: 0n,
    sellerNetworkFees: 0n, externallyPaidNetworkFees: 0n, sellerNetTransferMovement: 0n,
    supplierTestUsdcAtomic: 0n, vouchBudgetedHbarEquivalentTinybars: 0n,
    realRevenue: 0n,
  };
  const unresolved: { orderId: string; role: TransactionRole | "delivery"; transactionId?: string; reason: string }[] = [];
  const rows = [];
  const observedRefs = new Set<string>();
  const observedDuplicateFees = new Set<string>();

  for (const order of orders) {
    const classification = counterparties.get(order.id) ?? "unclassified";
    const updated = order.updated_at.getTime();
    const deliveredInWindow = order.status === "delivered" && updated >= from.getTime() && updated < to.getTime();
    const buyerRecord = order.payment_tx ? evidence.get(order.payment_tx) : undefined;
    let recognized = 0n;
    if (deliveredInWindow) {
      if (order.settlement_verified && buyerRecord && buyerRecord.result === "SUCCESS" &&
          consensusNanos(buyerRecord) <= toNanos(order.updated_at) && principal(order, "buyer", buyerRecord) === BigInt(order.amount)) {
        recognized = BigInt(order.amount);
        totals.recognizedTestnetReceipts += recognized;
        if (classification === "builder-controlled") totals.builderControlledTestnetReceipts += recognized;
        else if (classification === "independent-attested") totals.independentAttestedTestnetReceipts += recognized;
        else totals.unclassifiedTestnetReceipts += recognized;
      } else {
        unresolved.push({ orderId: order.id, role: "delivery", reason: "Delivery has no matching indexed buyer settlement." });
      }
    }

    const entries = [];
    const issueCount = unresolved.length;
    for (const role of roles) {
      const reference = transactionFor(order, role);
      if (!reference) continue;
      if (!supplierTransactionKey(reference)) {
        if (updated >= from.getTime() && updated < to.getTime()) {
          unresolved.push({ orderId: order.id, role, reason: "Stored transaction reference is invalid." });
        }
        continue;
      }
      if (!transactionStartsBefore(reference, to)) continue;
      const record = evidence.get(reference);
      if (!record) {
        const transactionId = supplierTransactionKey(reference)!;
        const startedAt = Number(transactionId.split("-")[1]) * 1_000;
        if (startedAt + 120_000 >= from.getTime() || updated >= from.getTime()) {
          unresolved.push({ orderId: order.id, role, transactionId, reason: "No unique indexed primary transaction was available." });
        }
        continue;
      }
      const sellerPaysFee = record.transactionId.startsWith(order.pay_to + "-");
      for (const duplicate of record.duplicateFees) {
        const time = consensusNanos(duplicate);
        const key = record.transactionId + "/" + duplicate.consensusTimestamp;
        if (time < fromNanos || time >= toNanosBound || observedDuplicateFees.has(key)) continue;
        observedDuplicateFees.add(key);
        if (duplicate.fee === null) {
          unresolved.push({ orderId: order.id, role, transactionId: record.transactionId, reason: "Duplicate transaction fee is unavailable." });
        }
        if (sellerPaysFee) totals.sellerNetworkFees += duplicate.fee ?? 0n;
        else totals.externallyPaidNetworkFees += duplicate.fee ?? 0n;
        entries.push({
          role, transactionId: record.transactionId, consensusTimestamp: duplicate.consensusTimestamp,
          hashScan: "https://hashscan.io/testnet/transaction/" + duplicate.consensusTimestamp,
          status: "DUPLICATE_TRANSACTION", principalTinybars: "0",
          networkFeeTinybars: duplicate.fee?.toString() ?? null, feePayer: sellerPaysFee ? "seller" : "external",
        });
      }
      const time = consensusNanos(record);
      if (time < fromNanos || time >= toNanosBound) continue;
      if (observedRefs.has(record.transactionId)) {
        unresolved.push({ orderId: order.id, role, transactionId: record.transactionId, reason: "Transaction reference appeared more than once." });
        continue;
      }
      observedRefs.add(record.transactionId);

      const amount = principal(order, role, record);
      const isVouch = role === "supplier" && order.supplier_provider === "vouch";
      const tokenAmount = isVouch && record.result === "SUCCESS" && amount !== null
        ? BigInt(order.supplier_spend_atomic ?? "0") : 0n;
      if (tokenAmount > 0n) {
        totals.supplierTestUsdcAtomic += tokenAmount;
        totals.vouchBudgetedHbarEquivalentTinybars += BigInt(order.supplier_intent);
      }
      if (amount === null || record.chargedFee === null) {
        unresolved.push({ orderId: order.id, role, transactionId: record.transactionId,
          reason: amount === null ? "Indexed transfers do not match the order." : "Network fee is unavailable." });
      }
      const fee = record.chargedFee ?? 0n;
      if (sellerPaysFee) totals.sellerNetworkFees += fee;
      else totals.externallyPaidNetworkFees += fee;

      if (amount !== null) {
        if (role === "buyer") {
          totals.buyerPayments += amount;
          if (order.status !== "delivered" && order.status !== "refunded") {
            totals.buyerPaymentsInPeriodAwaitingDeliveryOrRefundAsOfExport += amount;
          }
        }
        if (role === "supplier") {
          totals.supplierDebits += amount;
          if (order.status !== "delivered") totals.supplierDebitsWithoutDeliveryAsOfExport += amount;
        }
        if (role === "refund") totals.refundPrincipal += amount;
        const recordedPrincipal = role === "buyer" ? (order.settlement_verified ? order.amount : "0") :
          role === "supplier" ? (isVouch ? "0" : order.supplier_cost) : order.refund_amount;
        if (BigInt(recordedPrincipal) !== amount || (isVouch && tokenAmount > 0n && order.supplier_cost !== order.supplier_intent) || (role === "refund" && amount > 0n && BigInt(order.refund_fee) !== fee)) {
          unresolved.push({ orderId: order.id, role, transactionId: record.transactionId,
            reason: "The order record has not been reconciled to the indexed transfer." });
        }
      }
      entries.push({
        role, transactionId: record.transactionId, consensusTimestamp: record.consensusTimestamp,
        hashScan: "https://hashscan.io/testnet/transaction/" + record.consensusTimestamp,
        status: record.result, principalTinybars: amount?.toString() ?? null,
        ...(isVouch && { token: vouchAsset, tokenAtomicAmount: amount === null ? null : tokenAmount.toString(),
          budgetedHbarEquivalentTinybars: tokenAmount > 0n ? order.supplier_intent : null }),
        networkFeeTinybars: record.chargedFee?.toString() ?? null, feePayer: sellerPaysFee ? "seller" : "external",
      });
    }

    if (entries.length || deliveredInWindow || issueCount !== unresolved.length) {
      rows.push({ orderId: order.id, pair: order.pair, statusAsOfExport: order.status, counterparty: classification,
        recognizedTestnetReceiptsTinybars: recognized.toString(), entries });
    }
  }
  totals.sellerNetTransferMovement = totals.buyerPayments - totals.supplierDebits - totals.refundPrincipal - totals.sellerNetworkFees;
  const independentOrders = rows.filter(order => {
    if (order.counterparty !== "independent-attested" || order.statusAsOfExport !== "delivered" ||
        BigInt(order.recognizedTestnetReceiptsTinybars) <= 0n ||
        unresolved.some(issue => issue.orderId === order.orderId)) return false;
    const buyer = order.entries.find(entry => entry.role === "buyer" && entry.status === "SUCCESS" &&
      BigInt(entry.principalTinybars ?? "0") > 0n);
    const supplier = order.entries.find(entry => entry.role === "supplier" && entry.status === "SUCCESS" &&
      (BigInt(entry.principalTinybars ?? "0") > 0n ||
        ("tokenAtomicAmount" in entry && BigInt(entry.tokenAtomicAmount ?? "0") > 0n)));
    return Boolean(buyer && supplier && buyer.transactionId !== supplier.transactionId &&
      !order.entries.some(entry => entry.role === "refund" && BigInt(entry.principalTinybars ?? "0") > 0n));
  }).map(order => order.orderId);
  return {
    network: "hedera:testnet",
    period: { from: from.toISOString(), toExclusive: to.toISOString() },
    observedUnit: "tinybars",
    totals: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, value.toString()])),
    reconciliation: { completeForRecordedReferences: unresolved.length === 0, unresolved },
    independentTestnetWork: { reconciledOrderIds: independentOrders,
      note: "Buyer independence is operator-attested. Testnet activity is not real revenue." },
    orders: rows,
  };
}
