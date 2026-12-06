export const hcsNetwork = "hedera:testnet";
export const hcsDisclaimer = "TESTNET_NOT_REAL_REVENUE";
export const maxHcsMessageBytes = 1024;

export const hcsEntityId = /^0\.0\.[1-9]\d{0,18}$/;
export const hcsOrderId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const hcsTransactionId = /^0\.0\.[1-9]\d{0,18}-\d{9,12}-\d{9}$/;
export const hcsConsensusTime = /^\d{9,12}\.\d{9}$/;
export const hcsHash = /^[a-f0-9]{64}$/;
export const hcsAmount = /^(?:0|[1-9]\d{0,29})$/;
export const hcsSignedAmount = /^(?:0|-?[1-9]\d{0,29})$/;

export type HcsPeriod = { from: string; to: string };
export type HcsCounterparty = "builder-controlled" | "independent-attested" | "unclassified";

type Commitment = {
  version: 1;
  network: typeof hcsNetwork;
  seller: string;
  period: HcsPeriod;
  exportSha256: string;
};

export type HcsOrderMessage = Commitment & {
  type: "taskroute.order";
  orderId: string;
  status: "delivered" | "refunded";
  buyerTransaction: string;
  supplierTransactions: string[];
  refundTransactions: string[];
  counterparty: HcsCounterparty;
};

export type HcsSummaryMessage = Commitment & {
  type: "taskroute.ledger";
  orders: number;
  reconciledOrders: number;
  buyerPaymentsTinybars: string;
  supplierDebitsTinybars: string;
  refundsTinybars: string;
  contributionBeforeOperatingCostsTinybars: string;
  disclaimer: typeof hcsDisclaimer;
};

export type HcsMessage = HcsOrderMessage | HcsSummaryMessage;

export function hcsRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isHcsUtc(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export function isHcsCounterparty(value: unknown): value is HcsCounterparty {
  return value === "builder-controlled" || value === "independent-attested" || value === "unclassified";
}

function exactKeys(value: Record<string, unknown>, expected: string[]) {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function transactionList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 10 && Array.from(value).every(ref => matches(ref, hcsTransactionId));
}

export function parseHcsMessage(input: unknown): HcsMessage | null {
  if (!hcsRecord(input) || input.version !== 1 || input.network !== hcsNetwork ||
      !matches(input.seller, hcsEntityId) || !matches(input.exportSha256, hcsHash) ||
      !hcsRecord(input.period) || !exactKeys(input.period, ["from", "to"]) ||
      !isHcsUtc(input.period.from) || !isHcsUtc(input.period.to) || input.period.from >= input.period.to) return null;

  const base = { version: 1 as const, network: hcsNetwork, seller: input.seller,
    period: { from: input.period.from, to: input.period.to }, exportSha256: input.exportSha256 } as const;
  const sharedKeys = ["version", "network", "seller", "period", "exportSha256", "type"];
  if (input.type === "taskroute.order") {
    if (!exactKeys(input, [...sharedKeys, "orderId", "status", "buyerTransaction", "supplierTransactions", "refundTransactions", "counterparty"]) ||
        !matches(input.orderId, hcsOrderId) || (input.status !== "delivered" && input.status !== "refunded") ||
        !matches(input.buyerTransaction, hcsTransactionId) || !transactionList(input.supplierTransactions) ||
        !transactionList(input.refundTransactions) || !isHcsCounterparty(input.counterparty)) return null;
    const refs = [input.buyerTransaction, ...input.supplierTransactions, ...input.refundTransactions];
    if (new Set(refs).size !== refs.length || (input.status === "refunded" && !input.refundTransactions.length)) return null;
    return { ...base, type: input.type, orderId: input.orderId, status: input.status, buyerTransaction: input.buyerTransaction,
      supplierTransactions: input.supplierTransactions, refundTransactions: input.refundTransactions, counterparty: input.counterparty };
  }

  if (input.type !== "taskroute.ledger" ||
      !exactKeys(input, [...sharedKeys, "orders", "reconciledOrders", "buyerPaymentsTinybars", "supplierDebitsTinybars",
        "refundsTinybars", "contributionBeforeOperatingCostsTinybars", "disclaimer"]) ||
      typeof input.orders !== "number" || !Number.isSafeInteger(input.orders) || input.orders < 1 ||
      input.reconciledOrders !== input.orders || !matches(input.buyerPaymentsTinybars, hcsAmount) ||
      !matches(input.supplierDebitsTinybars, hcsAmount) || !matches(input.refundsTinybars, hcsAmount) ||
      !matches(input.contributionBeforeOperatingCostsTinybars, hcsSignedAmount) || input.disclaimer !== hcsDisclaimer) return null;
  return { ...base, type: input.type, orders: input.orders, reconciledOrders: input.reconciledOrders,
    buyerPaymentsTinybars: input.buyerPaymentsTinybars, supplierDebitsTinybars: input.supplierDebitsTinybars,
    refundsTinybars: input.refundsTinybars, contributionBeforeOperatingCostsTinybars: input.contributionBeforeOperatingCostsTinybars,
    disclaimer: input.disclaimer };
}
