import { scoutbookCheckoutEnabled } from "../lib/capabilities";
import { getFeePayer } from "./hedera-payments";
import { checkoutConfigured, checkoutIntakePaused, treasuryCanQuote } from "./orders";
import { sellerJobCost } from "./treasury";
import { quotePrice } from "./pricing";
import { composedWorkerReady, conditionalWorkerReady, mixedWorkerReady, workerHealth, workerProtocolVersion, type WorkerHealth } from "./worker-readiness";
import { matchesCheckoutRelease, reportReadinessError } from "./readiness-observations";
import { checkoutUpstream, relayCheckout } from "./checkout-upstream";

const checkoutBlockers = ["configuration", "paused", "worker", "reserve", "reserve_unverified", "facilitator"] as const;
type CheckoutBlocker = (typeof checkoutBlockers)[number] | null;
export function readCheckoutBlocker(value: unknown): CheckoutBlocker {
  return checkoutBlockers.find(blocker => blocker === value) ?? null;
}
type PaymentChecks = {
  blocker: CheckoutBlocker;
  reserve: "not_checked" | "sufficient" | "insufficient" | "unverified";
  facilitator: "not_checked" | "ready" | "unavailable" | "invalid_fee_payer";
};

export async function inspectCheckout(requiresRhizo = false, observedWorker?: WorkerHealth, signal?: AbortSignal): Promise<PaymentChecks> {
  signal?.throwIfAborted();
  const checks: PaymentChecks = { blocker: null, reserve: "not_checked", facilitator: "not_checked" };
  if (!checkoutConfigured()) return { ...checks, blocker: "configuration" };
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID!;
  try {
    const paused = await checkoutIntakePaused(seller);
    signal?.throwIfAborted();
    if (paused) return { ...checks, blocker: "paused" };
  } catch (error) {
    signal?.throwIfAborted();
    reportReadinessError("checkout-intake", error);
    return { ...checks, blocker: "configuration" };
  }
  const health = observedWorker ?? await workerHealth(seller);
  signal?.throwIfAborted();
  if (!health.accepting || (requiresRhizo && (!health.rhizoReady || process.env.TASKROUTE_RHIZO_TESTNET !== "true"))) {
    return { ...checks, blocker: "worker" };
  }

  try {
    // Check the minimum reserve here. The actual order must cover its full supplier cost.
    const operatingCost = sellerJobCost();
    const priceFloor = quotePrice(0n, 0n, operatingCost).toString();
    if (!await treasuryCanQuote(seller, priceFloor, "0", operatingCost, 0n, signal)) {
      return { ...checks, blocker: "reserve", reserve: "insufficient" };
    }
    checks.reserve = "sufficient";
  } catch (error) {
    signal?.throwIfAborted();
    reportReadinessError("seller-reserve", error);
    return { ...checks, blocker: "reserve_unverified", reserve: "unverified" };
  }

  try {
    signal?.throwIfAborted();
    if (await getFeePayer(signal) === seller) return { ...checks, blocker: "facilitator", facilitator: "invalid_fee_payer" };
    return { ...checks, facilitator: "ready" };
  } catch (error) {
    signal?.throwIfAborted();
    reportReadinessError("facilitator", error);
    return { ...checks, blocker: "facilitator", facilitator: "unavailable" };
  }
}

export async function checkoutBlocker(requiresRhizo = false) {
  return (await inspectCheckout(requiresRhizo)).blocker;
}

export async function publicCheckoutBlocker(requiresRhizo = false, conditional = false, composed = false, mixed: boolean | "scoutbook" = false): Promise<Awaited<ReturnType<typeof checkoutBlocker>>> {
  const scoutbookDisabled = mixed === "scoutbook" && !scoutbookCheckoutEnabled();
  if (!checkoutUpstream()) {
    const blocker = await checkoutBlocker(requiresRhizo);
    if (blocker || (!conditional && !composed && !mixed)) return blocker;
    if (scoutbookDisabled) return "configuration";
    const seller = process.env.HEDERA_SELLER_ACCOUNT_ID!;
    const ready = mixed ? await mixedWorkerReady(seller, requiresRhizo) :
      composed ? await composedWorkerReady(seller) : await conditionalWorkerReady(seller);
    return ready ? null : "worker";
  }
  try {
    const readiness = await (await relayCheckout("/api/readiness")).json();
    if (readiness?.checkoutAvailable?.testnet === true && readiness.testnetCheckoutBlocker === null) {
      if (readiness.workerReady?.testnet !== true || !matchesCheckoutRelease(readiness, workerProtocolVersion)) return "worker";
      if (scoutbookDisabled) return "configuration";
      if (conditional || composed || mixed) {
        const ready = mixed === "scoutbook"
          ? readiness.mixedCheckoutAvailable?.testnet === true && readiness.scoutbookCheckoutAvailable?.testnet === true &&
            (!composed || readiness.composedCheckoutAvailable?.testnet === true)
          : mixed ? readiness.mixedCheckoutAvailable?.testnet :
          composed ? readiness.composedCheckoutAvailable?.testnet : readiness.conditionalCheckoutAvailable?.testnet;
        if (ready !== true) return "worker";
      }
      return requiresRhizo && readiness.rhizoCheckoutAvailable?.testnet !== true ? "worker" : null;
    }
    const blocker = readCheckoutBlocker(readiness?.testnetCheckoutBlocker);
    if (blocker) return blocker;
  } catch {
    // The site can still preview a price and perform free lookups.
  }
  return "worker";
}
