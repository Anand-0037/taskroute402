import type { StoredOrder } from "./orders";

type ReceiptSource = Pick<StoredOrder,
  "pair" | "market_plan" | "supplier_decision" | "supplier_provider" | "supplier_cost" |
  "supplier_spend_atomic" | "supplier_tx" | "settlement_verified" | "subcontract_kind">;

const nativeHbar = "0.0.0";
const testUsdc = "0.0.429274";

export function buyerReceiptDetails(order: ReceiptSource) {
  const { market_plan, supplier_provider: provider, supplier_decision: decision } = order;
  const shortlist = decision?.candidates?.map(({ provider, status, amount, asset }) => ({
    provider, status, amount, asset,
  })) ?? [];
  const selectedAtQuote = decision?.selected ?? undefined;
  const eligible = shortlist.filter(candidate => candidate.status === "eligible");
  let reason = "This order has no saved route comparison.";
  if (provider === "rhizo") {
    reason = "Rhizo is the provider for this requested chat service.";
  } else if (selectedAtQuote && eligible.length > 1) {
    reason = "TaskRoute picked the lowest estimated cost among eligible quotes.";
  } else if (selectedAtQuote && eligible.length === 1) {
    reason = "This was the only eligible quote among the routes checked.";
  }

  // A proposed or uncertain supplier transaction must never look like a confirmed debit.
  const amountAtomic = provider === "vouch" ? order.supplier_spend_atomic : order.supplier_cost;
  const supplierDebit = order.settlement_verified && order.supplier_tx &&
    BigInt(order.supplier_cost) > 0n && amountAtomic && /^[1-9]\d*$/.test(amountAtomic)
    ? { amountAtomic, asset: provider === "vouch" ? testUsdc : nativeHbar }
    : undefined;
  return {
    promisedWork: market_plan?.deliverable ?? (provider === "rhizo" ? "One short text answer from Rhizo"
      : typeof order.pair === "string" ? order.pair.replace("-", "/") + " market snapshot with source and retrieval time" : undefined),
    route: provider && !order.subcontract_kind ? { provider, selectedAtQuote, reason, shortlist } : undefined,
    supplierDebit,
  };
}

export type BuyerReceiptDetails = ReturnType<typeof buyerReceiptDetails>;
