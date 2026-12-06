import type { MarketPair, SupplierQuote } from "./worker-supplier";
import { getSupplierQuote, isMarketPair, marketResult, mirrorContainsSupplierTransfer } from "./worker-supplier";
import { getVouchQuote, vouchBalance, vouchMarketResult, vouchTransferMatches } from "./vouch";

type SupplierId = SupplierQuote["provider"];
type CandidateStatus = "eligible" | "unavailable" | "insufficient-balance" | "expired" | "conflict";
type Candidate = {
  provider: SupplierId;
  status: CandidateStatus;
  costTinybars?: string;
  amount?: string;
  asset?: string;
};

export type SupplierDecision = {
  strategy: "lowest-eligible-estimated-cost";
  selected: SupplierId | null;
  candidates: Candidate[];
};

type SupplierAdapter = {
  supports: (pair: MarketPair) => boolean;
  quote: (pair: MarketPair, budget?: string, atomicBudget?: string) => Promise<SupplierQuote>;
  matchesTransfer: (payload: unknown, transaction: string, seller: string, quote: SupplierQuote) => boolean;
  result: (quote: SupplierQuote, input: unknown, earliestAggregation: number) => string;
};

const adapters = {
  oracle7: {
    supports: () => true,
    quote: (pair, budget) => getSupplierQuote(pair, budget),
    matchesTransfer: (payload, transaction, seller, quote) =>
      mirrorContainsSupplierTransfer(payload, transaction, seller, quote.payTo, quote.amount),
    result: (quote, input, earliestAcceptedTime) => marketResult(quote.pair, input, undefined, earliestAcceptedTime),
  },
  vouch: {
    supports: (pair) => pair === "BTC-USD",
    quote: (_pair, _budget, atomicBudget) => getVouchQuote(atomicBudget === undefined ? undefined : BigInt(atomicBudget)),
    matchesTransfer: (payload, transaction, seller, quote) => vouchTransferMatches(payload, transaction, seller, quote.amount),
    result: (_quote, input, earliestAggregation) => vouchMarketResult(input, earliestAggregation),
  },
} satisfies Record<SupplierId, SupplierAdapter>;

type VouchCapacity = (seller: string, tokenCost: bigint) => Promise<boolean>;

async function inspectCandidate(provider: SupplierId, pair: MarketPair, seller: string | undefined,
  vouchCapacity: VouchCapacity): Promise<{
  candidate: Candidate;
  quote?: SupplierQuote;
}> {
  const adapter: SupplierAdapter = adapters[provider];
  try {
    const quote = await adapter.quote(pair);
    const terms = { provider, costTinybars: quote.costTinybars, amount: quote.amount, asset: quote.asset };
    if (seller && (quote.payTo === seller || quote.requirement.extra.feePayer === seller)) {
      return { candidate: { ...terms, status: "conflict" } };
    }
    if (seller && provider === "vouch" && !await vouchCapacity(seller, BigInt(quote.amount))) {
      return { candidate: { ...terms, status: "insufficient-balance" } };
    }
    return { candidate: { ...terms, status: "eligible" }, quote };
  } catch {
    return { candidate: { provider, status: "unavailable" } };
  }
}

export async function selectSupplierRoute(pair: MarketPair, {
  seller, vouchCapacity = async (account, cost) => await vouchBalance(account) >= cost,
}: { seller?: string; vouchCapacity?: VouchCapacity } = {}) {
  const suppliers: SupplierId[] = ["oracle7"];
  if (process.env.TASKROUTE_VOUCH_FALLBACK === "true" && adapters.vouch.supports(pair)) suppliers.push("vouch");
  const inspected = await Promise.all(suppliers.map(supplier => inspectCandidate(supplier, pair, seller, vouchCapacity)));
  let selected: SupplierQuote | null = null;
  const candidates: Candidate[] = [];
  for (const { candidate, quote } of inspected) {
    if (quote && quote.deadlineMs <= Date.now()) {
      candidates.push({ ...candidate, status: "expired" });
      continue;
    }
    candidates.push(candidate);
    // A strict comparison preserves Oracle7 as the tie-breaker for equal estimates.
    if (quote && (!selected || BigInt(quote.costTinybars) < BigInt(selected.costTinybars))) selected = quote;
  }
  const decision: SupplierDecision = {
    strategy: "lowest-eligible-estimated-cost",
    selected: selected?.provider ?? null,
    candidates,
  };
  return { selected, decision };
}

export async function refreshSupplierQuote(provider: SupplierId, pair: string, budget: string, atomicBudget?: string) {
  const adapter: SupplierAdapter = adapters[provider];
  if (!isMarketPair(pair) || !adapter.supports(pair)) throw Error("The saved supplier does not support the order pair");
  if (provider === "vouch" && (!atomicBudget || !/^[1-9]\d{0,5}$/.test(atomicBudget))) {
    throw Error("The saved token spend cap is missing or invalid");
  }
  const quote = await adapter.quote(pair, budget, atomicBudget);
  if (BigInt(quote.costTinybars) > BigInt(budget)) throw Error("The supplier exceeds the saved order budget");
  return quote;
}

export function supplierTransferMatches(payload: unknown, transaction: string, seller: string, quote: SupplierQuote) {
  return adapters[quote.provider].matchesTransfer(payload, transaction, seller, quote);
}

export function formatSupplierResult(quote: SupplierQuote, input: unknown, earliestAggregation: number) {
  return adapters[quote.provider].result(quote, input, earliestAggregation);
}