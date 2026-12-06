import type { StoredOrder } from "./orders";

type ReceiptSource = Pick<StoredOrder,
  "pair" | "market_plan" | "supplier_decision" | "supplier_provider" | "supplier_cost" |
  "supplier_spend_atomic" | "supplier_tx" | "settlement_verified" | "subcontract_kind" | "mixed_lookups">;

const nativeHbar = "0.0.0";
const testUsdc = "0.0.429274";

export function buyerReceiptDetails(order: ReceiptSource) {
  const { market_plan, supplier_provider: provider, supplier_decision: decision } = order;
  const scoutbookCompositionIndependent = order.subcontract_kind === "composed_independent_scoutbook";
  const scoutbookComposition = order.subcontract_kind === "composed_scoutbook" || scoutbookCompositionIndependent;
  const composed = order.subcontract_kind === "composed_work" || scoutbookComposition;
  const mixed = order.subcontract_kind === "mixed_work";
  const scoutbook = (order.subcontract_kind === "scoutbook_feed" || mixed) && provider === "scoutbook" && order.pair === "SCOUTBOOK";
  const shortlist = decision?.candidates?.map(({ provider, status, amount, asset }) => ({
    provider, status, amount, asset,
  })) ?? [];
  const selectedAtQuote = decision?.selected ?? undefined;
  const eligible = shortlist.filter(candidate => candidate.status === "eligible");
  let reason = "This order has no saved route comparison.";
  if (scoutbook) {
    reason = "Scoutbook supplies the listings and their source links.";
  } else if (provider === "rhizo") {
    reason = "Rhizo is the provider for this requested chat service.";
  } else if (selectedAtQuote && eligible.length > 1) {
    reason = "TaskRoute picked the lowest estimated cost among eligible quotes.";
  } else if (selectedAtQuote && eligible.length === 1) {
    reason = "This was the only eligible quote among the routes checked.";
  }

  // A proposed or uncertain supplier transaction must never look like a confirmed debit.
  const amountAtomic = provider === "vouch" ? order.supplier_spend_atomic : order.supplier_cost;
  const supplierDebit = !composed && order.settlement_verified && order.supplier_tx &&
    BigInt(order.supplier_cost) > 0n && amountAtomic && /^[1-9]\d*$/.test(amountAtomic)
    ? { amountAtomic, asset: provider === "vouch" ? testUsdc : nativeHbar }
    : undefined;
  return {
    ...(mixed && { expectedLookupCount: Array.isArray(order.mixed_lookups) ? order.mixed_lookups.length : 0 }),
    ...(scoutbookComposition && { scoutbookComposition: true as const }),
    ...(scoutbookCompositionIndependent && { scoutbookCompositionIndependent: true as const }),
    promisedWork: scoutbookCompositionIndependent ? "Two requested outputs, including a source-linked Scoutbook shortlist"
      : scoutbookComposition ? "A source-linked Scoutbook shortlist and a Rhizo briefing based on those listings"
      : scoutbook ? mixed ? "A source-linked Scoutbook shortlist and the requested lookup results"
        : "A source-linked shortlist of open crypto contests and bounties"
      : mixed ? "Requested lookup results and one paid deliverable" : composed ? "Both requested steps in one result"
      : market_plan?.deliverable ?? (provider === "rhizo" ? "One short text answer from Rhizo"
        : typeof order.pair === "string" ? order.pair.replace("-", "/") + " market snapshot with source and retrieval time" : undefined),
    route: provider && (!order.subcontract_kind || mixed || scoutbook) ? { provider, selectedAtQuote, reason, shortlist } : undefined,
    supplierDebit,
  };
}

export type BuyerReceiptDetails = ReturnType<typeof buyerReceiptDetails>;
