import { evaluateConditionalDelivery, type ConditionalDecision, type ConditionalPolicy, type ConditionalReceipt, type MarketReading } from "../lib/conditional-market";
import { rhizoPayTo } from "./rhizo";
import type { StoredOrder } from "./orders";
import { mirrorAccountNet, mirrorTransferAmount, supplierPayTo, supplierTransactionKey } from "./worker-supplier";
import { refundReceipt } from "./refunds";
import { vouchAsset, vouchTransferMatches } from "./vouch";

export type LedgerOrder = Pick<StoredOrder,
  "id" | "pair" | "status" | "amount" | "pay_to" | "buyer_account" | "payment_tx" | "settlement_verified" |
  "supplier_tx" | "supplier_intent" | "supplier_cost" | "refund_tx" | "refund_amount" | "refund_fee" | "updated_at"> &
  Partial<Pick<StoredOrder, "supplier_provider" | "supplier_spend_atomic" | "delivered_at">> & {
    subcontract_kind?: string | null;
    conditional_policy?: ConditionalPolicy | null;
    conditional_decision?: ConditionalDecision | null;
    conditional_outcome?: ConditionalReceipt["outcome"] | null;
    conditional_confirmation?: MarketReading | null;
    supplier_budget?: string;
    subcontracts?: LedgerSubcontract[];
    failedRefunds?: LedgerFailedRefund[];
  };
export type LedgerSubcontract = {
  order_id: string;
  position: number;
  budget_tinybars: string;
  transaction_id: string | null;
  provider: string | null;
  attempted_tinybars: string | null;
  status: "pending" | "confirmed" | "failed" | "operator_review" | null;
  has_validated_result: boolean;
};
export type LedgerFailedRefund = {
  order_id: string; transaction_id: string; fee: string;
  consensus_at: string; failure_code: string; replacement_tx: string | null;
};
export type LedgerUnmatchedEvmTransfer = {
  order_id: string; transaction_id: string; seller: string; buyer: string; amount: string;
  consensus_at: string; recorded_at: Date; refund_tx: string | null; refund_fee: string | null;
};
export type Counterparty = "builder-controlled" | "independent-attested" | "unclassified";
type TransactionRole = "buyer" | "supplier" | "refund";

type Evidence = {
  transactionId: string; consensusTimestamp: string; result: string;
  name: string; transfers: unknown[]; chargedFee: bigint | null; payload: unknown;
  duplicateFees: { consensusTimestamp: string; fee: bigint | null }[];
};

function orderReferences(order: LedgerOrder): {
  role: TransactionRole; reference: string | null; subcontract?: LedgerSubcontract; failedRefund?: LedgerFailedRefund;
}[] {
  const suppliers = order.subcontract_kind === "market_brief" ? (order.subcontracts ?? []).map(subcontract => ({
    role: "supplier" as const, reference: subcontract.transaction_id, subcontract,
  })) : [{ role: "supplier" as const, reference: order.supplier_tx }];
  const archived = (order.failedRefunds ?? []).map(failedRefund => ({
    role: "refund" as const, reference: failedRefund.transaction_id, failedRefund,
  }));
  const latestRefundKey = order.refund_tx && supplierTransactionKey(order.refund_tx);
  const latestIsArchived = latestRefundKey && archived.some(entry => supplierTransactionKey(entry.reference) === latestRefundKey);
  const activeRefund = order.refund_tx && !latestIsArchived
    ? [{ role: "refund" as const, reference: order.refund_tx }] : [];
  return [{ role: "buyer", reference: order.payment_tx }, ...suppliers, ...archived, ...activeRefund];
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

export async function fetchOrderEvidence(orders: LedgerOrder[], end: Date, unmatched: LedgerUnmatchedEvmTransfer[] = []) {
  const aliases = new Map<string, Set<string>>();
  const references = [
    ...orders.flatMap(order => orderReferences(order).map(entry => entry.reference)),
    ...unmatched.flatMap(transfer => [transfer.transaction_id, transfer.refund_tx]),
  ];
  for (const reference of references) {
    if (reference === null || !transactionStartsBefore(reference, end)) continue;
    const transactionId = supplierTransactionKey(reference)!;
    const group = aliases.get(transactionId) ?? new Set<string>();
    group.add(reference);
    aliases.set(transactionId, group);
  }
  const unique = [...aliases.keys()];
  const evidence = new Map<string, Evidence | null>();
  // Limit concurrent requests to the read-only public Mirror Node.
  for (let index = 0; index < unique.length; index += 4) {
    const batch = await Promise.all(unique.slice(index, index + 4).map(async (reference) => {
      const url = "https://testnet.mirrornode.hedera.com/api/v1/transactions/" + reference;
      try {
        const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(6500) });
        return [reference, response.ok ? readEvidence(reference, await response.json()) : null] as const;
      } catch {
        return [reference, null] as const;
      }
    }));
    for (const [reference, record] of batch) {
      for (const alias of aliases.get(reference)!) evidence.set(alias, record);
    }
  }
  return evidence;
}

function principal(order: LedgerOrder, role: TransactionRole, record: Evidence, subcontract?: LedgerSubcontract,
  failedRefund?: LedgerFailedRefund) {
  if (failedRefund) {
    if (!order.buyer_account) return null;
    const receipt = refundReceipt(record.payload, record.transactionId, order.pay_to, order.buyer_account, order.amount);
    return receipt.status === "failed" && receipt.fee === failedRefund.fee &&
      receipt.consensusTimestamp === failedRefund.consensus_at && receipt.failureCode === failedRefund.failure_code ? 0n : null;
  }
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
    if (!subcontract && order.supplier_provider === "vouch") {
      return order.supplier_spend_atomic && vouchTransferMatches(record.payload,
        record.transactionId, order.pay_to, order.supplier_spend_atomic) ? 0n : null;
    }
    const provider = subcontract ? subcontract.provider : order.supplier_provider ?? "oracle7";
    if (provider !== "oracle7" && provider !== "rhizo") return null;
    const amount = BigInt(subcontract ? subcontract.attempted_tinybars ?? "0" : order.supplier_intent);
    return amount > 0n && record.name === "CRYPTOTRANSFER" && sellerNet === -amount &&
      mirrorAccountNet(record.transfers, provider === "rhizo" ? rhizoPayTo : supplierPayTo) === amount ? amount : null;
  }
  if (!order.buyer_account) return null;
  return refundReceipt(record.payload, record.transactionId, order.pay_to, order.buyer_account, order.amount)
    .status === "confirmed" ? paid : null;
}

function consensusNanos({ consensusTimestamp }: { consensusTimestamp: string }) {
  return BigInt(consensusTimestamp.replace(".", ""));
}

function verifiedSubcontracts(
  order: LedgerOrder, evidence: Map<string, Evidence | null>, buyer: Evidence, deliveredAt: Date,
  referenceCounts: Map<string, number>,
) {
  const steps = [...(order.subcontracts ?? [])].sort((first, second) => first.position - second.position);
  if (order.subcontract_kind !== "market_brief" || steps.length !== 2 || order.refund_tx ||
      referenceCounts.get(buyer.transactionId) !== 1) return false;
  let previous = consensusNanos(buyer);
  let total = 0n;
  for (const [index, step] of steps.entries()) {
    const record = step.transaction_id ? evidence.get(step.transaction_id) : null;
    const expectedProvider = index === 0 ? "oracle7" : "rhizo";
    if (step.order_id !== order.id || step.position !== index + 1 || step.provider !== expectedProvider ||
        step.status !== "confirmed" || !step.has_validated_result || record?.result !== "SUCCESS" ||
        referenceCounts.get(record.transactionId) !== 1) return false;
    const time = consensusNanos(record);
    const amount = principal(order, "supplier", record, step);
    if (amount === null || amount <= 0n || amount > BigInt(step.budget_tinybars) ||
        time <= previous || time > toNanos(deliveredAt)) return false;
    previous = time;
    total += amount;
  }
  return total === BigInt(order.supplier_cost);
}

function verifiedConditionalDelivery(order: LedgerOrder, evidence: Map<string, Evidence | null>, buyer: Evidence,
  deliveredAt: Date, referenceCounts: Map<string, number>) {
  const decision = order.conditional_decision;
  const policy = order.conditional_policy;
  if (!decision || !policy || order.refund_tx) return false;
  const result = evaluateConditionalDelivery(policy, decision, order.conditional_confirmation);
  if (!result || order.conditional_outcome !== result.outcome) return false;
  const retrieved = Date.parse(decision.primary.retrievedAt);
  if (retrieved > deliveredAt.getTime() || toNanos(new Date(retrieved)) < consensusNanos(buyer)) return false;
  if (result.outcome === "no-trigger") return !order.supplier_tx && order.supplier_cost === "0";
  if (!order.supplier_tx || Date.parse(order.conditional_confirmation!.retrievedAt) > deliveredAt.getTime()) return false;
  const purchase = evidence.get(order.supplier_tx);
  if (!purchase || purchase.result !== "SUCCESS" || referenceCounts.get(purchase.transactionId) !== 1 ||
      consensusNanos(purchase) <= consensusNanos(buyer) || consensusNanos(purchase) > toNanos(deliveredAt)) return false;
  const debit = principal(order, "supplier", purchase);
  return debit !== null && debit > 0n && debit === BigInt(order.supplier_cost) && debit <= BigInt(order.supplier_budget ?? "0");
}

type OrderEntry = {
  role: TransactionRole;
  transactionId: string;
  status: string;
  principalTinybars: string | null;
  networkFeeTinybars: string | null;
  feePayer: string;
  tokenAtomicAmount?: string | null;
};

function finalOrderEconomics(order: LedgerOrder, earned: bigint, entries: OrderEntry[], complete: boolean) {
  if (order.status !== "delivered" && order.status !== "refunded") return { status: "order-open" } as const;
  if (!complete) return { status: "incomplete-evidence" } as const;
  if (entries.some(entry => BigInt(entry.tokenAtomicAmount ?? "0") > 0n)) return { status: "mixed-assets" } as const;

  const principal = { buyer: 0n, supplier: 0n, refund: 0n };
  let sellerFees = 0n;
  for (const entry of entries) {
    principal[entry.role] += BigInt(entry.principalTinybars ?? "0");
    if (entry.feePayer === "seller") sellerFees += BigInt(entry.networkFeeTinybars ?? "0");
  }
  const charge = BigInt(order.amount);
  const matchedOutcome = order.status === "delivered"
    ? earned === charge && principal.refund === 0n && (principal.supplier > 0n ||
      (order.subcontract_kind === "conditional_market" && order.conditional_decision?.branch === "skip"))
    : earned === 0n && principal.refund === charge;
  if (!order.settlement_verified || !matchedOutcome || principal.buyer !== charge ||
      principal.supplier !== BigInt(order.supplier_cost)) return { status: "incomplete-evidence" } as const;

  return {
    status: "reconciled",
    earnedTinybars: earned.toString(),
    supplierSpendTinybars: principal.supplier.toString(),
    refundPrincipalTinybars: principal.refund.toString(),
    sellerFeesTinybars: sellerFees.toString(),
    // Refunded principal was never earned, so it is a cash reversal rather than another cost.
    contributionBeforeOperatingCostsTinybars: (earned - principal.supplier - sellerFees).toString(),
  } as const;
}

export function summarizeDemoLedger(
  orders: LedgerOrder[], evidence: Map<string, Evidence | null>, from: Date, to: Date,
  counterparties: Map<string, Counterparty>, builderAccounts: ReadonlySet<string> = new Set(),
  unmatched: LedgerUnmatchedEvmTransfer[] = [],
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
    unmatchedEvmDeposits: 0n, unmatchedEvmRefundPrincipal: 0n,
    unmatchedEvmDepositsInPeriodWithNoRecordedRefundAsOfExport: 0n,
    realRevenue: 0n,
  };
  type UnmatchedRole = "unmatched-evm-deposit" | "unmatched-evm-refund";
  const unresolved: { orderId: string; role: TransactionRole | UnmatchedRole | "delivery"; transactionId?: string; reason: string }[] = [];
  const rows = [];
  const observedRefs = new Set<string>();
  const observedDuplicateFees = new Set<string>();
  const unmatchedDeposits = new Set(unmatched.map(transfer => supplierTransactionKey(transfer.transaction_id)));
  const ordersWithUnmatchedTransfers = new Set(unmatched.map(transfer => transfer.order_id));
  let reconciledHbarOrders = 0;
  let reconciledHbarContribution = 0n;

  const referenceCounts = new Map<string, number>();
  for (const reference of [
    ...orders.flatMap(order => orderReferences(order).map(entry => entry.reference)),
    ...unmatched.flatMap(transfer => [transfer.transaction_id, transfer.refund_tx]),
  ]) {
    const transactionId = reference && supplierTransactionKey(reference);
    if (transactionId) referenceCounts.set(transactionId, (referenceCounts.get(transactionId) ?? 0) + 1);
  }

  for (const order of orders) {
    const buyer = order.buyer_account;
    const classification = buyer && (buyer === order.pay_to || builderAccounts.has(buyer))
      ? "builder-controlled" : counterparties.get(order.id) ?? "unclassified";
    const updated = order.updated_at.getTime();
    const deliveredAt = order.status === "delivered" ? order.delivered_at : null;
    const deliveredInWindow = deliveredAt && deliveredAt >= from && deliveredAt < to;
    const buyerRecord = order.payment_tx ? evidence.get(order.payment_tx) : undefined;
    const issueCount = unresolved.length;
    let recognized = 0n;
    if (deliveredInWindow) {
      if (!order.settlement_verified || !buyerRecord || buyerRecord.result !== "SUCCESS" ||
          referenceCounts.get(buyerRecord.transactionId) !== 1 || unmatchedDeposits.has(buyerRecord.transactionId) ||
          consensusNanos(buyerRecord) > toNanos(deliveredAt) ||
          principal(order, "buyer", buyerRecord) !== BigInt(order.amount)) {
        unresolved.push({ orderId: order.id, role: "delivery", reason: "Delivery has no matching indexed buyer settlement." });
      } else if (order.subcontract_kind === "conditional_market" &&
          !verifiedConditionalDelivery(order, evidence, buyerRecord, deliveredAt, referenceCounts)) {
        unresolved.push({ orderId: order.id, role: "delivery", reason: "The saved branch, delivery and indexed supplier spend do not reconcile." });
      } else if (order.subcontract_kind === "market_brief" && !verifiedSubcontracts(order, evidence, buyerRecord, deliveredAt, referenceCounts)) {
        unresolved.push({ orderId: order.id, role: "delivery", reason: "Delivery does not have two distinct reconciled subcontract purchases and results." });
      } else {
        recognized = BigInt(order.amount);
        totals.recognizedTestnetReceipts += recognized;
        if (classification === "builder-controlled") totals.builderControlledTestnetReceipts += recognized;
        else if (classification === "independent-attested") totals.independentAttestedTestnetReceipts += recognized;
        else totals.unclassifiedTestnetReceipts += recognized;
      }
    }

    if (deliveredInWindow && !order.subcontract_kind && order.supplier_tx && buyerRecord) {
      const purchase = evidence.get(order.supplier_tx);
      if (purchase?.result === "SUCCESS" && (referenceCounts.get(purchase.transactionId) !== 1 ||
          consensusNanos(purchase) <= consensusNanos(buyerRecord) || consensusNanos(purchase) > toNanos(deliveredAt))) {
        unresolved.push({ orderId: order.id, role: "delivery",
          reason: "The supplier transfer must be unique and settle after the buyer payment and before or at delivery." });
      }
    }

    const entries = [];
    for (const { role, reference, subcontract, failedRefund } of orderReferences(order)) {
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

      const amount = principal(order, role, record, subcontract, failedRefund);
      const isVouch = role === "supplier" && !subcontract && order.supplier_provider === "vouch";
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
          role === "supplier" ? (subcontract ? (subcontract.status === "confirmed" ? subcontract.attempted_tinybars ?? "0" : "0")
            : isVouch ? "0" : order.supplier_cost) : failedRefund ? "0" : order.refund_amount;
        if (BigInt(recordedPrincipal) !== amount || (isVouch && tokenAmount > 0n && order.supplier_cost !== order.supplier_intent) || (role === "refund" && amount > 0n && BigInt(order.refund_fee) !== fee)) {
          unresolved.push({ orderId: order.id, role, transactionId: record.transactionId,
            reason: "The order record has not been reconciled to the indexed transfer." });
        }
      }
      entries.push({
        role, transactionId: record.transactionId, consensusTimestamp: record.consensusTimestamp,
        ...(subcontract && { position: subcontract.position, provider: subcontract.provider, attemptStatus: subcontract.status }),
        hashScan: "https://hashscan.io/testnet/transaction/" + record.consensusTimestamp,
        status: record.result, principalTinybars: amount?.toString() ?? null,
        ...(failedRefund && { archivedFailedRefund: true, replacementTransactionId: failedRefund.replacement_tx }),
        ...(isVouch && { token: vouchAsset, tokenAtomicAmount: amount === null ? null : tokenAmount.toString(),
          budgetedHbarEquivalentTinybars: tokenAmount > 0n ? order.supplier_intent : null }),
        networkFeeTinybars: record.chargedFee?.toString() ?? null, feePayer: sellerPaysFee ? "seller" : "external",
      });
    }

    if (order.status === "delivered" && !deliveredAt &&
        (entries.length > 0 || (updated >= from.getTime() && updated < to.getTime()))) {
      unresolved.push({ orderId: order.id, role: "delivery", reason: "The recorded delivery has no delivery timestamp." });
    }
    if (entries.length || deliveredInWindow || issueCount !== unresolved.length) {
      const included = new Set(entries.filter(entry => entry.status !== "DUPLICATE_TRANSACTION")
        .map(entry => entry.transactionId));
      const allTransfersIncluded = orderReferences(order).every(({ reference }) => {
        if (!reference) return true;
        const record = evidence.get(reference);
        if (!record || !included.has(record.transactionId) || referenceCounts.get(record.transactionId) !== 1) return false;
        return !record.transactionId.startsWith(order.pay_to + "-") || record.duplicateFees.every(fee => {
          const time = consensusNanos(fee);
          return time >= fromNanos && time < toNanosBound;
        });
      });
      const economics = finalOrderEconomics(order, recognized, entries,
        allTransfersIncluded && issueCount === unresolved.length && !ordersWithUnmatchedTransfers.has(order.id));
      if (economics.status === "reconciled") {
        reconciledHbarOrders++;
        reconciledHbarContribution += BigInt(economics.contributionBeforeOperatingCostsTinybars);
      }
      rows.push({ orderId: order.id, pair: order.pair, statusAsOfExport: order.status, counterparty: classification,
        deliveredAt: deliveredAt?.toISOString() ?? null, recognizedTestnetReceiptsTinybars: recognized.toString(), economics,
        ...(order.subcontract_kind === "conditional_market" && { subcontractKind: order.subcontract_kind,
          conditionalPolicy: order.conditional_policy, conditionalDecision: order.conditional_decision,
          conditionalOutcome: order.conditional_outcome,
          maximumSupplierTinybars: order.supplier_budget,
          unusedSupplierTinybars: economics.status === "reconciled" && order.supplier_budget
            ? (BigInt(order.supplier_budget) - BigInt(economics.supplierSpendTinybars)).toString() : null,
        }),
        ...(order.subcontract_kind === "market_brief" && { subcontractKind: order.subcontract_kind,
          subcontracts: (order.subcontracts ?? []).map(step => ({
            position: step.position, provider: step.provider, maximumInputTinybars: step.budget_tinybars,
            attemptStatus: step.status ?? "not_started", validatedResult: step.has_validated_result,
            transactionId: step.transaction_id ? supplierTransactionKey(step.transaction_id) : null,
          })),
        }), entries });
    }
  }
  const unmatchedEvmTransfers = unmatched.flatMap(transfer => {
    const windowIncludes = (record: { consensusTimestamp: string }) => {
      const time = consensusNanos(record);
      return time >= fromNanos && time < toNanosBound;
    };
    const issuesBefore = unresolved.length;
    const expected = BigInt(transfer.amount);
    const references: [UnmatchedRole, string | null][] = [
      ["unmatched-evm-deposit", transfer.transaction_id], ["unmatched-evm-refund", transfer.refund_tx],
    ];
    const entries = references.flatMap(([role, reference]) => {
      if (reference === null) return [];
      const transactionId = supplierTransactionKey(reference);
      if (transactionId && !transactionStartsBefore(reference, to)) return [];
      const issues = (reason: string) => unresolved.push({ orderId: transfer.order_id, role,
        ...(transactionId && { transactionId }), reason });
      const record = evidence.get(reference);
      if (!transactionId || !record) {
        const recordedInWindow = transfer.recorded_at >= from && transfer.recorded_at < to;
        const knownConsensusInWindow = /^\d{9,12}\.\d{9}$/.test(transfer.consensus_at) &&
          windowIncludes({ consensusTimestamp: transfer.consensus_at });
        const validStart = transactionId && Number(transactionId.split("-")[1]) * 1000 + 120_000 >= from.getTime();
        if (recordedInWindow || knownConsensusInWindow || validStart) {
          issues(transactionId ? "No unique indexed primary transaction was available." : "Stored transaction reference is invalid.");
        }
        return [];
      }
      const sellerPaysFee = record.transactionId.startsWith(transfer.seller + "-");
      function entry(observation: { consensusTimestamp: string }, result: string, value: bigint | null, fee: bigint | null) {
        if (fee === null) issues("Network fee is unavailable.");
        if (sellerPaysFee) totals.sellerNetworkFees += fee ?? 0n;
        else totals.externallyPaidNetworkFees += fee ?? 0n;
        return {
          role, transactionId, consensusTimestamp: observation.consensusTimestamp,
          hashScan: "https://hashscan.io/testnet/transaction/" + observation.consensusTimestamp,
          status: result, principalTinybars: value?.toString() ?? null,
          networkFeeTinybars: fee?.toString() ?? null, feePayer: sellerPaysFee ? "seller" : "external",
        };
      }
      const read = record.duplicateFees.filter(duplicate => {
        const key = record.transactionId + "/" + duplicate.consensusTimestamp;
        if (!windowIncludes(duplicate) || observedDuplicateFees.has(key)) return false;
        observedDuplicateFees.add(key);
        return true;
      }).map(duplicate => entry(duplicate, "DUPLICATE_TRANSACTION", 0n, duplicate.fee));
      if (!windowIncludes(record)) return read;
      if (observedRefs.has(record.transactionId)) {
        issues("Transaction reference appeared more than once.");
        return read;
      }
      observedRefs.add(record.transactionId);
      let principal: bigint | null = null;
      if (record.result === "SUCCESS" && role === "unmatched-evm-deposit") {
        const buyerNet = mirrorAccountNet(record.transfers, transfer.buyer);
        if (record.name === "ETHEREUMTRANSACTION" && record.consensusTimestamp === transfer.consensus_at &&
            buyerNet !== null && buyerNet <= -expected && mirrorAccountNet(record.transfers, transfer.seller) === expected) {
          principal = expected;
          totals.unmatchedEvmDeposits += principal;
          if (!transfer.refund_tx) totals.unmatchedEvmDepositsInPeriodWithNoRecordedRefundAsOfExport += principal;
        }
      } else if (record.result === "SUCCESS") {
        const refund = refundReceipt(record.payload, transactionId, transfer.seller, transfer.buyer, transfer.amount);
        if (refund.status === "confirmed") {
          principal = expected;
          totals.unmatchedEvmRefundPrincipal += principal;
          if (refund.fee !== transfer.refund_fee) issues("Stored unmatched refund fee differs from the indexed fee.");
        }
      }
      if (principal === null) issues("Indexed transfers do not match the recorded unmatched payment or refund.");
      read.push(entry(record, record.result, principal, record.chargedFee));
      return read;
    });
    return entries.length || issuesBefore !== unresolved.length ? [{
      orderId: transfer.order_id, recordedDispositionAsOfExport: transfer.refund_tx ? "refund-recorded" : "pending",
      entries,
    }] : [];
  });
  totals.sellerNetTransferMovement = totals.buyerPayments + totals.unmatchedEvmDeposits - totals.supplierDebits -
    totals.refundPrincipal - totals.unmatchedEvmRefundPrincipal - totals.sellerNetworkFees;
  const independentOrders = rows.filter(order => {
    if (order.counterparty !== "independent-attested" || order.statusAsOfExport !== "delivered" ||
        BigInt(order.recognizedTestnetReceiptsTinybars) <= 0n ||
        unresolved.some(issue => issue.orderId === order.orderId)) return false;
    const buyer = order.entries.find(entry => entry.role === "buyer" && entry.status === "SUCCESS" &&
      BigInt(entry.principalTinybars ?? "0") > 0n);
    const suppliers = order.entries.filter(entry => entry.role === "supplier" && entry.status === "SUCCESS" &&
      (BigInt(entry.principalTinybars ?? "0") > 0n ||
        ("tokenAtomicAmount" in entry && BigInt(entry.tokenAtomicAmount ?? "0") > 0n)));
    const expectedInputs = order.subcontractKind === "market_brief" ? 2 : 1;
    return Boolean(buyer && suppliers.length === expectedInputs &&
      new Set([buyer.transactionId, ...suppliers.map(entry => entry.transactionId)]).size === expectedInputs + 1 &&
      !order.entries.some(entry => entry.role === "refund" && BigInt(entry.principalTinybars ?? "0") > 0n));
  }).map(order => order.orderId);
  return {
    network: "hedera:testnet",
    period: { from: from.toISOString(), toExclusive: to.toISOString() },
    observedUnit: "tinybars",
    totals: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, value.toString()])),
    reconciliation: { completeForRecordedReferences: unresolved.length === 0, unresolved },
    orderContribution: {
      reconciledHbarOrders,
      otherReportedOrders: rows.length - reconciledHbarOrders,
      beforeOperatingCostsTinybars: reconciledHbarOrders ? reconciledHbarContribution.toString() : null,
      note: "Covers reconciled closed HBAR orders across buyer classifications. Excludes operating expenses and mixed-asset orders. Testnet amounts are not real profit.",
    },
    independentTestnetWork: { reconciledOrderIds: independentOrders,
      note: "Buyer independence is operator-attested. Testnet activity is not real revenue." },
    orders: rows,
    unmatchedEvmTransfers,
  };
}
