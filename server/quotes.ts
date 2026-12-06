import { conditionalMarket, isCapabilityNetwork, marketBrief, marketSnapshot, paymentNetwork, rhizoChat } from "../lib/capabilities";
import { catalogCsv, catalogTaskQuery, searchCatalog } from "./catalog";
import { networkExchangeRate } from "./network-exchange-rate";
import { isTextDraft, passageTask } from "../lib/text-task";
import { discoveryAlternative, explanationAlternative } from "./task-followup";
import { domainLookupClarification, hasCombinedLookup, isRhizoRequest, requestKind, requestNetworkHint } from "../lib/request-kind";
import { publicCheckoutBlocker } from "./checkout-readiness";
import { checkoutUpstream, relayCheckout } from "./checkout-upstream";
import { getSupplierQuote, requestedMarketPairs } from "./worker-supplier";
import { marketBriefDeliverable, marketBriefPair } from "./market-brief";
import { checkoutPath, formatHbar, getFeePayer, network } from "./hedera-payments";
import { canFundVouchQuote, checkoutConfigured, issueQuote, QuoteCapacityReached, recentRefundLosses, treasuryCanQuote } from "./orders";
import { krakenAvailable } from "./kraken";
import { averageRefundLoss, quotePrice } from "./pricing";
import { acceptsConditionalTask, conditionalMarketExample } from "../lib/conditional-market";
import { marketClarification, planConditionalMarketTask, planMarketTask } from "./market-task";
import { selectSupplierRoute } from "./supplier-routing";
import { conditionalWorkerReady, workerReady } from "./worker-readiness";
import { orderReserve, sellerJobCost } from "./treasury";
import { readRhizoQuote, rhizoCommitment, rhizoProbe, rhizoPrompt, rhizoSpendCap } from "./rhizo";

type Input = { task?: unknown; maxPrice?: unknown; deadline?: unknown; network?: unknown };
const timeLimits: Record<string, number> = { asap: 900_000, hour: 3_600_000, today: 28_800_000, tomorrow: 86_400_000 };

function formatAtomicUsdc(amount: string) {
  return (Number(amount) / 1_000_000).toFixed(6).replace(/0+$/, "");
}

function response(value: object, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store", ...(status === 429 && { "Retry-After": "15" }) } });
}

function snapshotAlternative(pair: string, label = "Check " + pair.replace("-", "/") + " price only") {
  return { label, task: "Get a current " + pair.replace("-", "/") + " market snapshot" };
}

export function parseHbar(value: unknown) {
  if (typeof value !== "string" || !/^\d{1,6}(\.\d{1,8})?$/.test(value)) return 0n;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
}

export async function quoteRequest(input: unknown, useRemoteCheckout = false) {
  const { task, maxPrice, deadline, network: networkInput } =
    (typeof input === "object" && input !== null ? input : {}) as Input;
  if (typeof task !== "string" || task.trim().length < 2 || task.length > 1500) {
    return response({ kind: "invalid", message: "Enter a task between 2 and 1500 characters." }, 400);
  }
  const draft = isTextDraft(task);
  const passage = passageTask(task);
  const isChatRequest = isRhizoRequest(task) || draft || Boolean(passage);
  const kind = requestKind(task);
  const namedNetwork = requestNetworkHint(task);
  const requestedNetwork = networkInput === undefined
    ? namedNetwork && namedNetwork !== "both" ? namedNetwork : paymentNetwork
    : networkInput;
  if (!isCapabilityNetwork(requestedNetwork)) {
    return response({ kind: "invalid", message: "Choose Hedera testnet or mainnet." }, 400);
  }
  if (namedNetwork === "both") {
    return response({ kind: "invalid", message: "Choose one Hedera network per request. Run a separate lookup for the other network." }, 400);
  }
  if (namedNetwork && requestedNetwork !== namedNetwork) {
    return response({ kind: "invalid", message: "The task names a different network. Select that network and try again." }, 400);
  }
  if (!isChatRequest && hasCombinedLookup(task)) {
    return response({ kind: "invalid", message: "This combines separate tasks. Submit one request at a time so each result covers the work you asked for." }, 400);
  }
  const domainQuestion = domainLookupClarification(task);
  if (!isChatRequest && domainQuestion) return response({ kind: "clarify", ...domainQuestion });
  const catalog = catalogTaskQuery(task);
  if (catalog) {
    if (catalog.csv) {
      const result = await catalogCsv(requestedNetwork, catalog.query);
      if (!result.available) return response({ kind: "unavailable", message: "The x402 sources are unavailable. Try again shortly." }, 503);
      return response({ kind: "catalog", network: requestedNetwork, ...result,
        message: result.offers + " matching offers on " + requestedNetwork.replace("hedera:", "Hedera ") +
          (result.partial ? ". Some sources did not complete." : ".") });
    }
    const result = await searchCatalog(requestedNetwork, catalog.query);
    if (!result.available) return response({ kind: "unavailable", message: "The x402 sources are unavailable. Try again shortly." }, 503);
    return response({ kind: "catalog-search", network: requestedNetwork, query: catalog.query, offers: result.listings.length,
      listings: result.listings.slice(0, 5), sources: result.sources, partial: result.partial, observedAt: result.observedAt,
      message: (result.listings.length ? result.listings.length + " matching offers" : "No matching offers in the sources checked") +
        " on " + requestedNetwork.replace("hedera:", "Hedera ") +
        (result.partial ? ". Some sources did not complete." : ".") });
  }
  if (kind === "exchange-rate") {
    try {
      const rate = await networkExchangeRate(requestedNetwork);
      return response({ kind: "exchange-rate", network: requestedNetwork, ...rate,
        message: "Hedera uses this rate to convert network fees. Market prices are available through the testnet snapshot." });
    } catch {
      return response({ kind: "unavailable", message: "The selected Hedera Mirror Node did not return a current network rate." }, 503);
    }
  }
  if (kind === "web-search") {
    return response({ kind: "unavailable", message: "General web search is unavailable. You can look up x402 listings on a domain in the supplier catalog.",
      alternatives: [{ label: "Search x402 listings for web search", task: "Find x402 services for web search" }] });
  }
  if (requestedNetwork !== paymentNetwork) {
    return response({ kind: "unavailable", message: "Mainnet offers x402 supplier lookup and the Hedera network exchange rate. Paid orders use testnet." });
  }

  if (passage && !passage.hasSource && process.env.TASKROUTE_RHIZO_TESTNET === "true") {
    return response({ kind: "clarify", message: "Paste the short passage after a colon in your request. Use up to 450 characters of public text." });
  }
  const chatPrompt = rhizoPrompt(task);
  const briefPair = marketBriefPair(task);
  if (briefPair && process.env.TASKROUTE_RHIZO_TESTNET !== "true") {
    return response({ kind: "unavailable", message: "The market brief is unavailable while its text supplier is disabled. You can check the price on its own.",
      alternatives: [snapshotAlternative(briefPair)] });
  }
  if (isChatRequest && (!chatPrompt || process.env.TASKROUTE_RHIZO_TESTNET !== "true")) {
    if (draft || passage) return response({ kind: "unavailable", message: "This request needs a text supplier. Rhizo text orders are disabled here.",
      alternatives: [{ label: "Find text generation suppliers", task: "Find x402 services for text generation" }] });
    return response({ kind: "unavailable", message: chatPrompt
      ? "Rhizo testnet checkout is disabled here." : "Enter a Rhizo prompt of 1 to 1,000 characters." });
  }
  if (!isChatRequest && /\b(prices?|pricing|market|quote|snapshot|volatility)\b|\/USD\b/i.test(task)) {
    const pairs = requestedMarketPairs(task);
    if (pairs.length > 1) {
      return response({ kind: "invalid", message: "Choose one asset per snapshot.",
        alternatives: pairs.map((pair) => {
          const label = pair.replace("-", "/");
          return { label, task: "Get a current " + label + " market snapshot" };
        }) }, 400);
    }
  }
  const conditionalPlan = planConditionalMarketTask(task);
  if (acceptsConditionalTask(task) && !conditionalPlan) {
    return response({ kind: "clarify", message: "Specify one BTC/USD threshold in dollars and whether to check above or below.",
      alternatives: [{ label: "Use a conditional BTC/USD check", task: conditionalMarketExample }] });
  }
  const plan = conditionalPlan ?? (briefPair ? {
    pair: briefPair, deliverable: marketBriefDeliverable(briefPair),
    steps: ["Buy and verify a sourced Oracle7 market snapshot", "Send checked market facts to Rhizo for a short explanation",
      "Verify both supplier debits before delivering the combined brief"],
    thresholdDirection: undefined,
  } : isChatRequest ? null : planMarketTask(task));
  if (!plan && !chatPrompt) {
    const marketQuestion = marketClarification(task);
    if (marketQuestion) return response({ kind: "clarify", ...marketQuestion });
    const discovery = discoveryAlternative(task);
    if (discovery) return response({ kind: "unavailable", ...discovery });
    const explanation = process.env.TASKROUTE_RHIZO_TESTNET === "true" && explanationAlternative(task);
    if (explanation) return response({ kind: "clarify", ...explanation });
    return response({ kind: "unavailable", message: "No approved service can fulfill that request. You can search the supplier catalog by task or domain." });
  }

  const preview = maxPrice === undefined || maxPrice === "";
  const budget = parseHbar(maxPrice);
  if (!preview && budget <= 0n) {
    return response({ kind: "invalid", message: "For a paid job, enter a positive test HBAR budget." }, 400);
  }
  const delivery = deadline === undefined && preview ? "asap" : deadline;
  if (typeof delivery !== "string" || !Object.hasOwn(timeLimits, delivery)) {
    return response({ kind: "invalid", message: "Choose a delivery deadline." }, 400);
  }
  const remoteCheckout = useRemoteCheckout && !!checkoutUpstream();
  if (remoteCheckout && !preview && (!conditionalPlan || await publicCheckoutBlocker(false, true) === null)) {
    try {
      return await relayCheckout("/api/quote", undefined, JSON.stringify({ task, maxPrice, deadline: delivery, network: requestedNetwork }));
    } catch {
      // A failed quote relay can still provide a local, non-payable estimate.
    }
  }

  let stage = "supplier";
  try {
    const configuredSeller = checkoutConfigured() && !(conditionalPlan && remoteCheckout)
      ? process.env.HEDERA_SELLER_ACCOUNT_ID! : undefined;
    let briefOffers: [Awaited<ReturnType<typeof getSupplierQuote>>, Awaited<ReturnType<typeof readRhizoQuote>>] | null = null;
    if (briefPair) {
      const [snapshot, explanation] = await Promise.allSettled([getSupplierQuote(briefPair), readRhizoQuote(rhizoProbe)]);
      if (snapshot.status === "rejected") throw snapshot.reason;
      if (explanation.status === "rejected") {
        const eligible = !configuredSeller || (snapshot.value.payTo !== configuredSeller &&
          snapshot.value.requirement.extra.feePayer !== configuredSeller);
        return response({ kind: "unavailable",
          message: eligible
            ? "The explanation supplier could not quote this brief. You can check the market price on its own. No charge was made."
            : "No eligible supplier can quote this brief right now. No charge was made.",
          alternatives: eligible ? [snapshotAlternative(briefPair)] : undefined }, 503);
      }
      briefOffers = [snapshot.value, explanation.value];
    }
    const routing = plan && !briefOffers && !conditionalPlan ? await selectSupplierRoute(plan.pair, { seller: configuredSeller, vouchCapacity: canFundVouchQuote }) : null;
    const supplier = conditionalPlan ? await getSupplierQuote(conditionalPlan.pair)
      : briefOffers ? briefOffers[0] : routing ? routing.selected : await readRhizoQuote(rhizoProbe);
    const decision = routing?.decision;
    const work = plan ? { deliverable: plan.deliverable, steps: plan.steps } : {
      deliverable: passage?.deliverable ?? (draft ? "One short plain-text draft from Rhizo" : "One short text answer from Rhizo"),
      steps: ["Confirm buyer payment on Hedera testnet", "Requote and submit the exact prompt to Rhizo",
        "Confirm supplier payment and deliver the answer to the paid order"],
    };
    if (!supplier) {
      return response({ kind: "unavailable", message: "No eligible supplier can quote this request right now. You have not been charged.",
        work, procurement: decision }, 503);
    }
    if (configuredSeller && (briefOffers ?? [supplier]).some(offer =>
      offer.payTo === configuredSeller || offer.requirement.extra.feePayer === configuredSeller)) {
      return response({ kind: "unavailable", message: "This seller cannot use the available payment route." });
    }
    const freshnessNote = conditionalPlan
      ? "TaskRoute only reports agreement when both observation times are recent and within 30 seconds. Missing or incompatible observation times lead to review."
      : plan ? (
      supplier.provider === "vouch"
        ? "TaskRoute checks when Vouch aggregated the data. The individual market observation times may be unknown."
        : "TaskRoute reports when it retrieved the data. Oracle7 may omit when the market price was observed, so there is no guaranteed maximum age."
    ) + (plan.thresholdDirection ? " The comparison uses the supplier's reported price." : "") : undefined;
    const sampleCost = BigInt(supplier.costTinybars) + (briefOffers ? BigInt(briefOffers[1].costTinybars) : 0n);
    // The public sample checks availability. The quote reserves the maximum allowed Rhizo charge.
    const cost = briefOffers ? BigInt(briefOffers[0].costTinybars) + rhizoSpendCap
      : supplier.provider === "rhizo" ? rhizoSpendCap : sampleCost;
    const ready = configuredSeller && (conditionalPlan ? await conditionalWorkerReady(configuredSeller)
      : await workerReady(configuredSeller, isChatRequest || !!briefOffers));
    const seller = ready ? configuredSeller : null;
    stage = "pricing";
    const recent = seller ? await recentRefundLosses(seller) : null;
    const risk = recent ? averageRefundLoss(recent.totalLoss, recent.deliveredCount) : 0n;
    const operatingCost = sellerJobCost();
    const operatingCostConfigured = process.env.TASKROUTE_JOB_COST_TINYBARS !== undefined;
    const price = quotePrice(cost, risk, operatingCost);
    const capabilityId = conditionalPlan ? conditionalMarket.id : briefOffers ? marketBrief.id : plan ? marketSnapshot.id : rhizoChat.id;
    const base = { kind: "matched", capabilityId, capability: conditionalPlan ? conditionalMarket.label : briefOffers ? briefPair + " market brief" : plan ? plan.pair + " market snapshot" : "Rhizo chat",
      format: "Text", supplierMinimum: formatHbar(sampleCost), network,
      supplier: briefOffers ? "Oracle7 and Rhizo" : { oracle7: "Oracle7", vouch: "Vouch", rhizo: "Rhizo" }[supplier.provider],
      inputSharing: briefOffers ? "TaskRoute shares the checked market pair, price and availability of its observation time with Rhizo."
        : chatPrompt ? "After payment, TaskRoute sends your prompt to Rhizo to generate the answer. Use public or non-sensitive text." : undefined,
      supplierPrice: supplier.provider === "vouch" ? formatAtomicUsdc(supplier.amount) + " test USDC"
        : (conditionalPlan || briefOffers || supplier.provider === "rhizo" ? "Up to " : "") + formatHbar(cost) + " test HBAR",
      supplierPricingNote: conditionalPlan
        ? "The fixed price reserves one Oracle7 purchase. TaskRoute skips that purchase unless the timestamped Kraken trade meets your rule."
        : briefOffers ? "Separate supplier budgets. Oracle7 up to " + formatHbar(BigInt(briefOffers[0].costTinybars)) +
        " test HBAR and Rhizo up to " + formatHbar(rhizoSpendCap) + " test HBAR."
        : chatPrompt ? "The fixed buyer price covers TaskRoute’s maximum supplier spend for this request. Rhizo can quote a different price for your prompt. A charge above this limit is never authorized."
          : undefined,
      conditionalPolicy: conditionalPlan?.conditionalVerification,
      buyerCap: preview ? undefined : formatHbar(budget), estimatedTotal: formatHbar(price), work, freshnessNote, procurement: decision,
      estimate: { operatingCost: formatHbar(operatingCost), operatingCostConfigured, refundLoss: formatHbar(risk),
        contribution: formatHbar(price - cost - operatingCost - risk) } };
    if (preview) {
      return response({ ...base, message: seller || (useRemoteCheckout && checkoutUpstream())
        ? "Price estimate only. Enter a test HBAR budget to check whether this order can be funded."
        : "Price estimate only. Testnet checkout is unavailable here." });
    }
    if (budget < price) {
      const message = "The estimated order price of " + formatHbar(price) +
        " test HBAR is above your " + base.buyerCap + " test HBAR cap.";
      if (briefPair && briefOffers) {
        const snapshotPrice = quotePrice(BigInt(briefOffers[0].costTinybars), risk, operatingCost);
        if (snapshotPrice <= budget) {
          const pair = briefPair.replace("-", "/");
          return response({ ...base, kind: "budget", message: message + " You can check the snapshot on its own without the explanation.",
            alternatives: [snapshotAlternative(briefPair, "Check " + pair + " price only · estimated " + formatHbar(snapshotPrice) + " test HBAR")] });
        }
      }
      return response({ ...base, kind: "budget", message });
    }
    if (!seller) {
      return response({ ...base, message: conditionalPlan && (configuredSeller || remoteCheckout)
        ? "Quote preview only. Conditional checkout needs matching web and worker releases."
        : configuredSeller ? "Quote preview only. Checkout is paused while the fulfillment worker is unavailable."
        : "Quote preview only. This environment has no configured Hedera testnet checkout." });
    }

    if (conditionalPlan && !await krakenAvailable()) {
      return response({ ...base, kind: "unavailable",
        message: "Kraken could not provide a recent BTC/USD trade. Try again shortly. You have not been charged." }, 503);
    }
    stage = "treasury";
    if (!await treasuryCanQuote(seller, price.toString(), cost.toString(), operatingCost, risk)) {
      const reserve = formatHbar(orderReserve(price.toString(), cost.toString(), operatingCost));
      return response({ ...base, kind: "unavailable", message: "TaskRoute needs " + reserve +
        " test HBAR of available seller funds for this order, including supplier spend and a possible refund. " +
        "The seller cannot cover it right now. Your wallet has not been charged." });
    }
    stage = "facilitator";
    const feePayer = await getFeePayer();
    if (feePayer === seller) throw Error("Buyer settlement fee must use the external fee payer");
    stage = "storage";
    const now = Date.now();
    const order = await issueQuote({
      task: task.trim(), pair: plan?.pair ?? "RHIZO-CHAT", marketPlan: plan ?? undefined, supplierDecision: decision,
      supplierRequestHash: chatPrompt ? rhizoCommitment(chatPrompt) : undefined,
      operatingCost: operatingCostConfigured ? operatingCost.toString() : undefined, refundLoss: risk.toString(), amount: price.toString(), supplierBudget: cost.toString(),
      payTo: seller, feePayer, supplierProvider: supplier.provider,
      supplierOfferAtomic: supplier.provider === "vouch" ? supplier.amount : undefined,
      subcontractBudgets: briefOffers ? [briefOffers[0].costTinybars, rhizoSpendCap.toString()] : undefined,
      deadlineAt: new Date(now + timeLimits[delivery]),
      expiresAt: new Date(Math.min(now + 100_000, supplier.deadlineMs, briefOffers?.[1].deadlineMs ?? Infinity)),
    });
    return response({ ...base, message: "The worker will recheck supplier terms before each purchase.",
      quote: { id: order.id, amount: formatHbar(price), currency: "HBAR", network, expiresAt: order.expires_at.toISOString(),
        deliveryDeadline: order.deadline_at.toISOString(),
        checkoutPath: checkoutPath(order.id) },
    });
  } catch (error) {
    if (error instanceof QuoteCapacityReached) {
      return response({ kind: "unavailable", message: "Too many unpaid quotes are open. Try again shortly. You have not been charged." }, 429);
    }
    console.warn("Testnet quote unavailable.", { stage });
    return response({ kind: "unavailable", message: stage === "facilitator"
      ? "The Hedera payment facilitator is temporarily unavailable. You have not been charged."
      : stage === "treasury" ? "TaskRoute could not verify its available funds. Try again shortly. Your wallet has not been charged."
        : "A live testnet quote could not be prepared. Try again shortly." }, 503);
  }
}
