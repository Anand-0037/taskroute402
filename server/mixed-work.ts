import { matchApprovedPaidStep } from "./approved-work";
import { paymentNetwork } from "../lib/capabilities";
import { maxMixedCatalogOffers, mixedLookupsMatch, readMixedLookups, type MixedLookupResult, type MixedLookupStep } from "../lib/mixed-work";
import { excludesPaidWork, isFreeLookup, requestNetworkHint, splitLookupRequest } from "../lib/request-kind";
import { catalogCsv, catalogTaskQuery } from "./catalog";
import { networkExchangeRate } from "./network-exchange-rate";

export function planMixedWork(task: string) {
  const parts = splitLookupRequest(task);
  if (!parts || parts.every(part => isFreeLookup(part.kind))) return null;
  const work = { deliverable: "One paid result and the requested lookup results", steps: parts.map(part => part.task) };
  if (parts.some(part => part.dependent)) return { kind: "clarify", work,
    message: "Give each lookup and paid task its own inputs. This order cannot use a lookup result as a supplier prompt." } as const;
  const paid = parts.filter(part => !isFreeLookup(part.kind));
  const [step] = paid;
  const unsupported = { kind: "unavailable", work,
    message: "This mixes separate tasks that TaskRoute cannot fulfill together. Combine eligible lookups with one supported paid output." } as const;
  if (paid.length !== 1 || step.kind !== "order") return unsupported;
  if (excludesPaidWork.test(task)) return { kind: "unavailable", work,
    message: "The requested output needs a paid supplier. Your request excludes payment, so no quote was created." } as const;
  const paidStep = matchApprovedPaidStep(step.command, true);
  if (!paidStep) return unsupported;
  const lookups: MixedLookupStep[] = [];
  for (const part of parts.filter(part => isFreeLookup(part.kind))) {
    if (part.kind === "exchange-rate") lookups.push({ kind: "exchange-rate" });
    else {
      const query = catalogTaskQuery(part.command);
      if (!query) return unsupported;
      lookups.push({ kind: query.csv ? "catalog" : "catalog-search", query: query.query });
    }
  }
  if (!readMixedLookups(lookups)) return { kind: "clarify", work,
    message: "Choose up to three distinct lookups and one paid output for this order." } as const;
  return { kind: "ready", paidTask: step.command, requiresRhizo: paidStep.provider === "rhizo", lookups, work,
    namedMainnet: parts.some(part => requestNetworkHint(part.command) === "hedera:mainnet") } as const;
}

export async function runMixedLookups(steps: readonly MixedLookupStep[]) {
  const planned = readMixedLookups(steps);
  if (!planned) throw Error("Invalid saved lookup plan.");
  const results = await Promise.all(planned.map(async (step): Promise<MixedLookupResult> => {
    if (step.kind === "exchange-rate") return { kind: step.kind, network: paymentNetwork, ...await networkExchangeRate(paymentNetwork) };
    const { csv, offers, partial, available } = await catalogCsv(paymentNetwork, step.query);
    if (!available || offers > maxMixedCatalogOffers) throw Error("The requested catalog lookup is unavailable or too large.");
    return { kind: step.kind, network: paymentNetwork, query: step.query, offers, partial, csv };
  }));
  if (!mixedLookupsMatch(planned, results)) throw Error("The lookup results do not match the saved plan.");
  return results;
}
