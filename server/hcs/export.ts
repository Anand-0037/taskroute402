import { createHash } from "node:crypto";
import {
  hcsAmount, hcsConsensusTime, hcsDisclaimer, hcsEntityId, hcsNetwork, hcsOrderId, hcsRecord,
  hcsSignedAmount, hcsTransactionId, isHcsCounterparty, isHcsUtc, maxHcsMessageBytes, parseHcsMessage,
  type HcsMessage, type HcsOrderMessage, type HcsPeriod, type HcsSummaryMessage,
} from "./schema";

const amountFields = {
  buyerPayments: "buyerPaymentsTinybars",
  supplierDebits: "supplierDebitsTinybars",
  refundPrincipal: "refundsTinybars",
  recognizedTestnetReceipts: "earnedReceiptsTinybars",
  sellerNetworkFees: "sellerNetworkFeesTinybars",
  externallyPaidNetworkFees: "externallyPaidNetworkFeesTinybars",
} as const;

function checkedString(input: unknown, pattern: RegExp, label: string) {
  if (typeof input !== "string" || !pattern.test(input)) throw Error("Invalid " + label + " in reconciled ledger.");
  return input;
}

function amount(input: unknown, signed = false) {
  return BigInt(checkedString(input, signed ? hcsSignedAmount : hcsAmount, "financial amount"));
}

function withinPeriod(timestamp: string, period: HcsPeriod) {
  const indexed = BigInt(timestamp.replace(".", ""));
  return BigInt(Date.parse(period.from)) * 1_000_000n <= indexed &&
    indexed < BigInt(Date.parse(period.to)) * 1_000_000n;
}

function publicEntry(entry: unknown, period: HcsPeriod) {
  if (!hcsRecord(entry) || (entry.role !== "buyer" && entry.role !== "supplier" && entry.role !== "refund") ||
      (entry.feePayer !== "seller" && entry.feePayer !== "external")) throw Error("Invalid transaction entry in reconciled ledger.");
  const transactionId = checkedString(entry.transactionId, hcsTransactionId, "transaction ID");
  const consensusTimestamp = checkedString(entry.consensusTimestamp, hcsConsensusTime, "consensus timestamp");
  if (!withinPeriod(consensusTimestamp, period)) throw Error("Transaction evidence falls outside the selected ledger period.");
  const status = checkedString(entry.status, /^[A-Z][A-Z_0-9]{1,65}$/, "transaction status");
  const principal = amount(entry.principalTinybars);
  if (status !== "SUCCESS" && principal !== 0n) throw Error("A failed transaction claims a principal transfer.");
  return {
    role: entry.role, transactionId, consensusTimestamp, status, principalTinybars: principal.toString(),
    networkFeeTinybars: amount(entry.networkFeeTinybars).toString(), feePayer: entry.feePayer,
    hashScan: "https://hashscan.io/testnet/transaction/" + consensusTimestamp,
  } as const;
}

function compareKey(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function publicOrder(order: unknown, period: HcsPeriod) {
  if (!hcsRecord(order) || (order.statusAsOfExport !== "delivered" && order.statusAsOfExport !== "refunded") ||
      !isHcsCounterparty(order.counterparty) || !hcsRecord(order.economics) || order.economics.status !== "reconciled" ||
      !Array.isArray(order.entries)) {
    throw Error("HCS publication requires closed, fully reconciled HBAR orders.");
  }
  const orderId = checkedString(order.orderId, hcsOrderId, "order ID");
  const entries = order.entries.map(entry => publicEntry(entry, period)).sort((left, right) =>
    compareKey(left.consensusTimestamp.padStart(22, "0"), right.consensusTimestamp.padStart(22, "0")) ||
    compareKey(left.transactionId, right.transactionId));
  const amounts = { buyer: 0n, supplier: 0n, refund: 0n };
  let sellerFees = 0n;
  for (const entry of entries) {
    amounts[entry.role] += BigInt(entry.principalTinybars);
    if (entry.feePayer === "seller") sellerFees += BigInt(entry.networkFeeTinybars);
  }
  const refs = (role: typeof entries[number]["role"]) =>
    [...new Set(entries.filter(entry => entry.role === role).map(entry => entry.transactionId))];
  const buyerRefs = refs("buyer");
  const earned = amount(order.economics.earnedTinybars);
  const contribution = earned - amounts.supplier - sellerFees;
  const delivered = order.statusAsOfExport === "delivered";
  const skip = order.subcontractKind === "conditional_market" && hcsRecord(order.conditionalDecision) && order.conditionalDecision.branch === "skip";
  if (buyerRefs.length !== 1 || amounts.buyer <= 0n || (delivered
      ? earned !== amounts.buyer || amounts.refund !== 0n || (amounts.supplier === 0n && !skip) ||
        !isHcsUtc(order.deliveredAt) || order.deliveredAt < period.from || order.deliveredAt >= period.to
      : earned !== 0n || amounts.refund !== amounts.buyer || order.deliveredAt !== null) ||
      earned !== amount(order.recognizedTestnetReceiptsTinybars) ||
      amounts.supplier !== amount(order.economics.supplierSpendTinybars) ||
      amounts.refund !== amount(order.economics.refundPrincipalTinybars) ||
      sellerFees !== amount(order.economics.sellerFeesTinybars) ||
      contribution !== amount(order.economics.contributionBeforeOperatingCostsTinybars, true)) {
    throw Error("Recorded order economics do not match its reconciled transaction evidence.");
  }
  return {
    orderId, status: order.statusAsOfExport, deliveredAt: delivered ? order.deliveredAt as string : null,
    counterparty: order.counterparty,
    buyerTransaction: buyerRefs[0], supplierTransactions: refs("supplier"), refundTransactions: refs("refund"),
    economics: {
      buyerPaymentsTinybars: amounts.buyer.toString(), earnedReceiptsTinybars: earned.toString(),
      supplierDebitsTinybars: amounts.supplier.toString(), refundsTinybars: amounts.refund.toString(),
      sellerNetworkFeesTinybars: sellerFees.toString(), contributionBeforeOperatingCostsTinybars: contribution.toString(),
    },
    entries,
  } as const;
}

function jsonBytes(value: object) {
  // Both public payloads are constructed from fixed-order allowlists and sorted arrays.
  return Buffer.from(JSON.stringify(value), "utf8");
}

export function encodeHcsMessage(message: HcsMessage) {
  const checked = parseHcsMessage(message);
  if (!checked) throw Error("Invalid HCS publication message.");
  const bytes = jsonBytes(checked);
  if (bytes.byteLength > maxHcsMessageBytes) throw Error("HCS message exceeds the 1024-byte UTF-8 limit.");
  return bytes;
}

export function prepareHcsPublication(input: unknown) {
  if (!hcsRecord(input) || input.network !== hcsNetwork || input.observedUnit !== "tinybars" ||
      !hcsRecord(input.period) || !isHcsUtc(input.period.from) || !isHcsUtc(input.period.toExclusive) ||
      input.period.from >= input.period.toExclusive || !hcsRecord(input.reconciliation) ||
      input.reconciliation.completeForRecordedReferences !== true || !Array.isArray(input.reconciliation.unresolved) ||
      input.reconciliation.unresolved.length !== 0 || !hcsRecord(input.totals) ||
      !hcsRecord(input.orderContribution) || !Array.isArray(input.orders) || !input.orders.length ||
      !Array.isArray(input.unmatchedEvmTransfers) || input.unmatchedEvmTransfers.length !== 0 ||
      (input.selectedOrder !== undefined && input.selectedOrder !== null)) {
    throw Error("Use a nonempty, fully reconciled testnet period report without unresolved or unmatched activity.");
  }
  const seller = checkedString(input.seller, hcsEntityId, "seller account");
  const period = { from: input.period.from, to: input.period.toExclusive };
  const orders = input.orders.map(order => publicOrder(order, period)).sort((left, right) => compareKey(left.orderId, right.orderId));
  if (new Set(orders.map(order => order.orderId)).size !== orders.length) throw Error("An order occurs more than once.");
  const seen = new Map<string, string>();
  const observed = new Set<string>();
  const primaryRefs = new Set<string>();
  const aggregate = {
    buyerPaymentsTinybars: 0n, supplierDebitsTinybars: 0n, refundsTinybars: 0n, earnedReceiptsTinybars: 0n,
    sellerNetworkFeesTinybars: 0n, externallyPaidNetworkFeesTinybars: 0n, contributionBeforeOperatingCostsTinybars: 0n,
  };
  for (const order of orders) {
    for (const entry of order.entries) {
      const owner = order.orderId + "/" + entry.role;
      const previous = seen.get(entry.transactionId);
      const primary = entry.status !== "DUPLICATE_TRANSACTION";
      if ((previous && previous !== owner) || observed.has(entry.consensusTimestamp) ||
          (primary && primaryRefs.has(entry.transactionId))) {
        throw Error("Transaction evidence occurs more than once.");
      }
      if ((entry.feePayer === "seller") !== entry.transactionId.startsWith(seller + "-")) {
        throw Error("A recorded transaction must identify the actual fee payer.");
      }
      if (primary) primaryRefs.add(entry.transactionId);
      seen.set(entry.transactionId, owner);
      observed.add(entry.consensusTimestamp);
      if (entry.feePayer === "external") aggregate.externallyPaidNetworkFeesTinybars += BigInt(entry.networkFeeTinybars);
    }
    for (const key of Object.keys(order.economics) as (keyof typeof order.economics)[]) {
      aggregate[key] += BigInt(order.economics[key]);
    }
  }
  if (primaryRefs.size !== seen.size) throw Error("A duplicate fee has no matching primary transaction.");
  for (const [original, published] of Object.entries(amountFields)) {
    if (amount(input.totals[original]) !== aggregate[published]) throw Error("Period totals do not match the reconciled order evidence.");
  }
  if (input.orderContribution.reconciledHbarOrders !== orders.length || input.orderContribution.otherReportedOrders !== 0 ||
      amount(input.orderContribution.beforeOperatingCostsTinybars, true) !== aggregate.contributionBeforeOperatingCostsTinybars ||
      amount(input.totals.realRevenue) !== 0n || amount(input.totals.supplierTestUsdcAtomic) !== 0n ||
      amount(input.totals.unmatchedEvmDeposits) !== 0n || amount(input.totals.unmatchedEvmRefundPrincipal) !== 0n) {
    throw Error("The report's contribution or asset totals do not match the reconciled HBAR evidence.");
  }
  const totals = {
    buyerPaymentsTinybars: aggregate.buyerPaymentsTinybars.toString(),
    supplierDebitsTinybars: aggregate.supplierDebitsTinybars.toString(),
    refundsTinybars: aggregate.refundsTinybars.toString(),
    earnedReceiptsTinybars: aggregate.earnedReceiptsTinybars.toString(),
    sellerNetworkFeesTinybars: aggregate.sellerNetworkFeesTinybars.toString(),
    externallyPaidNetworkFeesTinybars: aggregate.externallyPaidNetworkFeesTinybars.toString(),
    contributionBeforeOperatingCostsTinybars: aggregate.contributionBeforeOperatingCostsTinybars.toString(),
  };
  const base = { version: 1, network: hcsNetwork, seller, period } as const;
  const bytes = jsonBytes({ ...base, observedUnit: "tinybars", disclaimer: hcsDisclaimer, totals, orders });
  const reportSha256 = createHash("sha256").update(bytes).digest("hex");
  const summary: HcsSummaryMessage = {
    ...base, type: "taskroute.ledger", exportSha256: reportSha256,
    orders: orders.length, reconciledOrders: orders.length,
    buyerPaymentsTinybars: totals.buyerPaymentsTinybars, supplierDebitsTinybars: totals.supplierDebitsTinybars,
    refundsTinybars: totals.refundsTinybars,
    contributionBeforeOperatingCostsTinybars: totals.contributionBeforeOperatingCostsTinybars, disclaimer: hcsDisclaimer,
  };
  const messages = orders.map(order => {
    const evidence: HcsOrderMessage = {
      ...base, type: "taskroute.order", exportSha256: reportSha256, orderId: order.orderId,
      status: order.status, counterparty: order.counterparty, buyerTransaction: order.buyerTransaction,
      supplierTransactions: order.supplierTransactions, refundTransactions: order.refundTransactions,
    };
    return { key: "order:" + order.orderId, bytes: encodeHcsMessage(evidence) };
  });
  messages.push({ key: "summary", bytes: encodeHcsMessage(summary) });
  return { bytes, reportSha256, seller, messages };
}
