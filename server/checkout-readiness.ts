import { capabilities, needsRhizoWorker } from "@/lib/capabilities";
import { conditionalMarketId } from "@/lib/conditional-market";
import { getFeePayer } from "./hedera-payments";
import { checkoutConfigured, treasuryCanQuote } from "./orders";
import { sellerJobCost } from "./treasury";
import { quotePrice } from "./pricing";
import { conditionalWorkerReady, workerHealth, workerProtocolVersion, type WorkerHealth } from "./worker-readiness";
import { releaseCommit, reportReadinessError } from "./readiness-observations";
import { checkoutUpstream, relayCheckout } from "./checkout-upstream";

type CheckoutBlocker = "configuration" | "worker" | "reserve" | "reserve_unverified" | "facilitator" | null;
type PaymentChecks = {
  blocker: CheckoutBlocker;
  reserve: "not_checked" | "sufficient" | "insufficient" | "unverified";
  facilitator: "not_checked" | "ready" | "unavailable" | "invalid_fee_payer";
};

export async function inspectCheckout(requiresRhizo = false, observedWorker?: WorkerHealth): Promise<PaymentChecks> {
  const checks: PaymentChecks = { blocker: null, reserve: "not_checked", facilitator: "not_checked" };
  if (!checkoutConfigured()) return { ...checks, blocker: "configuration" };
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID!;
  const health = observedWorker ?? await workerHealth(seller);
  if (!health.accepting || (requiresRhizo && (!health.rhizoReady || process.env.TASKROUTE_RHIZO_TESTNET !== "true"))) {
    return { ...checks, blocker: "worker" };
  }

  try {
    // Check the minimum reserve here. The actual order must cover its full supplier cost.
    const operatingCost = sellerJobCost();
    const priceFloor = quotePrice(0n, 0n, operatingCost).toString();
    if (!await treasuryCanQuote(seller, priceFloor, "0", operatingCost)) {
      return { ...checks, blocker: "reserve", reserve: "insufficient" };
    }
    checks.reserve = "sufficient";
  } catch (error) {
    reportReadinessError("seller-reserve", error);
    return { ...checks, blocker: "reserve_unverified", reserve: "unverified" };
  }

  try {
    if (await getFeePayer() === seller) return { ...checks, blocker: "facilitator", facilitator: "invalid_fee_payer" };
    return { ...checks, facilitator: "ready" };
  } catch (error) {
    reportReadinessError("facilitator", error);
    return { ...checks, blocker: "facilitator", facilitator: "unavailable" };
  }
}

export async function checkoutBlocker(requiresRhizo = false) {
  return (await inspectCheckout(requiresRhizo)).blocker;
}

export async function publicCheckoutBlocker(requiresRhizo = false, conditional = false): Promise<Awaited<ReturnType<typeof checkoutBlocker>>> {
  if (!checkoutUpstream()) {
    const blocker = await checkoutBlocker(requiresRhizo);
    if (blocker || !conditional) return blocker;
    return await conditionalWorkerReady(process.env.HEDERA_SELLER_ACCOUNT_ID!) ? null : "worker";
  }
  try {
    const readiness = await (await relayCheckout("/api/readiness")).json();
    if (readiness?.checkoutAvailable?.testnet === true && readiness.testnetCheckoutBlocker === null) {
      if (conditional) {
        const webBuild = releaseCommit();
        if (readiness.conditionalCheckoutAvailable?.testnet !== true ||
            readiness.release?.requiredWorkerProtocol !== workerProtocolVersion ||
            (!webBuild || releaseCommit(readiness.version ?? null) !== webBuild)) return "worker";
      }
      return requiresRhizo && readiness.rhizoCheckoutAvailable?.testnet !== true ? "worker" : null;
    }
    const blocker = readiness?.testnetCheckoutBlocker;
    if (blocker === "configuration" || blocker === "worker" || blocker === "reserve" ||
        blocker === "reserve_unverified" || blocker === "facilitator") return blocker;
  } catch {
    // The site can still preview a price and perform free lookups.
  }
  return "worker";
}

export async function capabilityCheckoutBlockers() {
  const [standard, rhizo, conditional] = await Promise.all([
    publicCheckoutBlocker(),
    capabilities.some(({ id }) => needsRhizoWorker(id)) ? publicCheckoutBlocker(true) : "worker" as const,
    publicCheckoutBlocker(false, true),
  ]);
  return { standard, rhizo, conditional };
}

export function capabilityAvailability(
  capability: { id: string; requiresPayment: boolean },
  blockers: Awaited<ReturnType<typeof capabilityCheckoutBlockers>>,
) {
  if (!capability.requiresPayment) return "free_lookup";
  const blocker = capability.id === conditionalMarketId ? blockers.conditional
    : needsRhizoWorker(capability.id) ? blockers.rhizo : blockers.standard;
  return blocker === null ? "checkout_ready" : "preview_only";
}
