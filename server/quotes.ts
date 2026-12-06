import { isScoutbookTask, scoutbookFeed } from "../lib/scoutbook-task";
import { getScoutbookQuote } from "./scoutbook";
import { conditionalMarket, isCapabilityNetwork, lookupComposition, marketBrief, marketSnapshot, paymentNetwork, rhizoChat, type CapabilityNetwork } from "../lib/capabilities";
import { catalogCsv, catalogTaskQuery, searchCatalog } from "./catalog";
import { networkExchangeRate } from "./network-exchange-rate";
import { isTextDraft, passageTask } from "../lib/text-task";
import { discoveryAlternative } from "./task-followup";
import { findOutcomeSuppliers, findSubcontractLeads } from "./outcome-discovery";
import { domainLookupClarification, explanationPrompt, generalTextPrompt, isFreeLookup, isRhizoRequest, requestKind, requestNetworkHint, splitLookupRequest, withoutRequestNetwork } from "../lib/request-kind";
import { publicCheckoutBlocker } from "./checkout-readiness";
import { checkoutUpstream, relayCheckout } from "./checkout-upstream";
import { getSupplierQuote, requestedMarketPairs } from "./worker-supplier";
import { marketBriefDeliverable, marketBriefPair } from "./market-brief";
import { checkoutPath, formatHbar, getFeePayer, network } from "./hedera-payments";
import { canFundVouchQuote, checkoutConfigured, checkoutIntakePaused, CheckoutPaused,
  issueQuote, QuoteCapacityReached, recentRefundLosses, treasuryCanQuote } from "./orders";
import { krakenAvailable } from "./kraken";
import { averageRefundLoss, quotePrice } from "./pricing";
import { acceptsConditionalTask, conditionalMarketExample } from "../lib/conditional-market";
import { marketClarification, planConditionalMarketTask, planMarketTask } from "./market-task";
import { selectSupplierRoute } from "./supplier-routing";
import { composedWorkerReady, conditionalWorkerReady, mixedWorkerReady, workerReady } from "./worker-readiness";
import { orderReserve, sellerJobCost } from "./treasury";
import { readRhizoQuote, rhizoCommitment, rhizoProbe, rhizoPrompt, rhizoSpendCap } from "./rhizo";

import { requestsVideo, videoCheckoutUnavailable } from "../lib/video-task";
import { jobTemplate } from "../lib/job-plan";
import { planJob } from "./job-plan";
import { checkVideoSupplierOffer } from "./video-supplier";
import { composedWorkId } from "../lib/composed-work";
import { planComposedWork, priceComposedWork } from "./composed-work";
import { mixedWorkId } from "../lib/mixed-work";
import { planMixedWork } from "./mixed-work";

type Input = { task?: unknown; maxPrice?: unknown; deadline?: unknown; network?: unknown; checkVideoSupplier?: unknown; confirmTestnet?: unknown };
const pausedQuoteMessage = "New Testnet checkout is paused. Price previews and existing order recovery are available.";
const timeLimits: Record<string, number> = { asap: 900_000, hour: 3_600_000, today: 28_800_000, tomorrow: 86_400_000 };

function formatAtomicUsdc(amount: string) {
  return (Number(amount) / 1_000_000).toFixed(6).replace(/0+$/, "");
}

function response(value: object, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store", ...(status === 429 && { "Retry-After": "15" }) } });
}

async function unavailableWithDiscovery(task: string, network: CapabilityNetwork,
  details: { message: string; alternatives?: Array<{ label: string; task: string }>; work?: { deliverable: string; steps: string[] }; videoSupplierOffer?: unknown }) {
  const supplierDiscovery = await findOutcomeSuppliers(task, network);
  return response({ kind: "unavailable", ...details, ...(supplierDiscovery && { supplierDiscovery }) });
}

function snapshotAlternative(pair: string, label = "Check " + pair.replace("-", "/") + " price only") {
  return { label, task: "Get a current " + pair.replace("-", "/") + " market snapshot" };
}

export function parseHbar(value: unknown) {
  if (typeof value !== "string" || !/^\d{1,6}(\.\d{1,8})?$/.test(value)) return 0n;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
}

async function runFreeLookup(task: string, selectedNetwork: CapabilityNetwork): Promise<Response | null> {
  const catalog = catalogTaskQuery(task);
  if (catalog) {
    if (catalog.csv) {
      const result = await catalogCsv(selectedNetwork, catalog.query);
      if (!result.available) return response({ kind: "unavailable", message: "The x402 sources are unavailable. Try again shortly." }, 503);
      return response({ kind: "catalog", network: selectedNetwork, ...result,
        message: result.offers + " matching offers on " + selectedNetwork.replace("hedera:", "Hedera ") +
          (result.partial ? ". Some sources did not complete." : ".") });
    }
    const result = await searchCatalog(selectedNetwork, catalog.query);
    if (!result.available) return response({ kind: "unavailable", message: "The x402 sources are unavailable. Try again shortly." }, 503);
    return response({ kind: "catalog-search", network: selectedNetwork, query: catalog.query, offers: result.listings.length,
      listings: result.listings.slice(0, 5), sources: result.sources, partial: result.partial, observedAt: result.observedAt,
      message: (result.listings.length ? result.listings.length + " matching offers" : "No matching offers in the sources checked") +
        " on " + selectedNetwork.replace("hedera:", "Hedera ") +
        (result.partial ? ". Some sources did not complete." : ".") });
  }
  if (requestKind(task) === "exchange-rate") {
    try {
      const rate = await networkExchangeRate(selectedNetwork);
      return response({ kind: "exchange-rate", network: selectedNetwork, ...rate,
        message: "Hedera uses this rate to convert network fees. Market prices are available through the testnet snapshot." });
    } catch {
      return response({ kind: "unavailable", message: "The selected Hedera Mirror Node did not return a current network rate." }, 503);
    }
  }
  return null;
}

export async function quoteRequest(input: unknown, useRemoteCheckout = false): Promise<Response> {
  const { task: brief, maxPrice, deadline, network: networkInput, checkVideoSupplier, confirmTestnet } =
    (typeof input === "object" && input !== null ? input : {}) as Input;
  if (typeof brief !== "string" || brief.trim().length < 2 || brief.length > 1500) {
    return response({ kind: "invalid", message: "Enter a task between 2 and 1500 characters." }, 400);
  }
  const mixed = planMixedWork(brief);
  const task = mixed?.kind === "ready" ? mixed.paidTask : brief;
  const kind = requestKind(task);
  const scoutbook = isScoutbookTask(task);
  const scoutbookCheckout = process.env.TASKROUTE_SCOUTBOOK_TESTNET === "true";
  const draft = isTextDraft(task);
  const passage = passageTask(task);
  const explanation = kind === "order" ? explanationPrompt(task) : null;
  const isChatRequest = Boolean(explanation || draft || passage || isRhizoRequest(task));
  // Keep the worker input compatible with existing Rhizo orders and retain the requested text as its prompt.
  const supplierTask = explanation ? "Ask Rhizo: " + explanation : task;
  const textDeliverable = passage?.deliverable ?? (draft ? "One short plain-text draft"
    : explanation ? "A short AI explanation without web research" : "One short text answer");
  const namedNetwork = requestNetworkHint(brief);
  const selectedNetwork = networkInput === undefined
    ? namedNetwork && namedNetwork !== "both" ? namedNetwork : paymentNetwork
    : networkInput;
  if (!isCapabilityNetwork(selectedNetwork)) {
    return response({ kind: "invalid", message: "Choose Hedera testnet or mainnet." }, 400);
  }
  if (namedNetwork === "both") {
    return response({ kind: "invalid", message: "Choose one Hedera network per request. Run a separate lookup for the other network." }, 400);
  }
  const explicitTestnetOnMainnet = kind === "order" && selectedNetwork === "hedera:mainnet" && namedNetwork === paymentNetwork;
  if (namedNetwork && selectedNetwork !== namedNetwork && !explicitTestnetOnMainnet) {
    return response({ kind: "invalid", message: "The task names a different network. Select that network and try again." }, 400);
  }
  if (confirmTestnet !== undefined && (typeof confirmTestnet !== "boolean" ||
      (confirmTestnet && (selectedNetwork !== "hedera:mainnet" || kind !== "order")))) {
    return response({ kind: "invalid", message: "Testnet confirmation applies only to a Mainnet order request." }, 400);
  }
  // Big jobs (e.g. a UGC video ad) are staffed with several live x402 agents and sold at one price.
  if (!isChatRequest && !confirmTestnet && checkVideoSupplier !== true && jobTemplate(brief)) {
    const plan = await planJob(brief).catch(() => null);
    if (plan) return response({ kind: "job-plan", network: selectedNetwork, message: plan.verdict, plan });
  }
  if (mixed && mixed.kind !== "ready") {
    if (mixed.kind === "unavailable") return unavailableWithDiscovery(brief, selectedNetwork, mixed);
    return response(mixed);
  }
  if (mixed?.namedMainnet) return response({ kind: "unavailable", work: mixed.work,
    message: "This request specifies Mainnet. Keep the Mainnet lookup separate, or ask for both results on Hedera Testnet." });
  const steps = mixed ? null : splitLookupRequest(brief);
  if (steps) {
    if (steps.length > lookupComposition.maximumSteps) return response({ kind: "invalid", message: "Use up to four lookups in a single request." }, 400);
    if (steps.some(step => step.dependent)) return response({ kind: "clarify",
      message: "What should the later step do with the earlier result? TaskRoute can run these lookups together when each has its own inputs." });
    if (confirmTestnet || steps.some(step => !isFreeLookup(step.kind))) {
      return unavailableWithDiscovery(brief, selectedNetwork, { message: "This request includes separate tasks that TaskRoute cannot fulfill together yet. No payment is available for the combined request.",
        work: { deliverable: "Combined request", steps: steps.map(step => step.task) } });
    }
    if (steps.some(step => {
      const network = requestNetworkHint(step.command);
      return network && network !== selectedNetwork;
    })) return response({ kind: "invalid", message: "Choose one Hedera network for all steps in a combined lookup." }, 400);
    const results = await Promise.all(steps.map(async step => {
      try {
        const reply = await runFreeLookup(step.command, selectedNetwork);
        if (!reply) throw Error("No lookup handler matched this step.");
        const lookup = await reply.json();
        if (reply.ok && (lookup.kind === "exchange-rate" || lookup.kind === "catalog" || lookup.kind === "catalog-search") &&
            lookup.network === selectedNetwork && lookup.quote === undefined) return { task: step.task, result: lookup };
        return { task: step.task, result: { kind: "unavailable", message: lookup.message, retryable: !reply.ok } };
      } catch {
        return { task: step.task, result: { kind: "unavailable", message: "This lookup did not complete. Try again shortly.", retryable: true } };
      }
    }));
    const complete = results.every(step => step.result.kind !== "unavailable" && !step.result.partial);
    return response({ kind: "combined", network: selectedNetwork, complete, results,
      message: complete ? "All requested lookups completed." : "Some lookups were unavailable or returned incomplete results." });
  }
  const composed = planComposedWork(task);
  if (composed && composed.kind !== "ready") {
    if (composed.kind === "unavailable") return unavailableWithDiscovery(brief, selectedNetwork, composed);
    return response(composed);
  }
  if (composed?.requiresRhizo && process.env.TASKROUTE_RHIZO_TESTNET !== "true") return response({
    kind: "unavailable", work: composed.work, message: "Combined paid checkout is disabled on this deployment.",
  });
  const scoutbookRequired = scoutbook || composed?.scoutbook === true;
  const domainQuestion = domainLookupClarification(task);
  if (!composed && !isChatRequest && domainQuestion) return response({ kind: "clarify", ...domainQuestion });
  const lookup = composed ? null : await runFreeLookup(task, selectedNetwork);
  if (lookup) return lookup;
  if (!composed && kind === "web-search") {
    return unavailableWithDiscovery(brief, selectedNetwork, { message: "TaskRoute cannot complete a general web search on this network.",
      alternatives: [{ label: "Search x402 listings for web search", task: "Find x402 services for web search" }] });
  }
  if (!composed && !isChatRequest && requestsVideo(task)) {
    const videoSupplierOffer = !confirmTestnet && checkVideoSupplier === true ? await checkVideoSupplierOffer() : null;
    return unavailableWithDiscovery(brief, selectedNetwork, { message: videoCheckoutUnavailable + " You have not been charged.",
      alternatives: discoveryAlternative(task)?.alternatives,
      ...(videoSupplierOffer ? { videoSupplierOffer } : {}) });
  }
  if (!composed && passage && !passage.hasSource && process.env.TASKROUTE_RHIZO_TESTNET === "true") {
    return response({ kind: "clarify", message: "Paste the short passage after a colon in your request. Use up to 450 characters of public text." });
  }
  const chatPrompt = composed ? null : rhizoPrompt(supplierTask);
  const orderTask = isChatRequest ? task : withoutRequestNetwork(task);
  const briefPair = composed ? null : marketBriefPair(orderTask);
  if (briefPair && process.env.TASKROUTE_RHIZO_TESTNET !== "true") {
    return response({ kind: "unavailable", message: "The market brief is unavailable while its text supplier is disabled. You can check the price on its own.",
      alternatives: [snapshotAlternative(briefPair)] });
  }
  if (!composed && isChatRequest && (!chatPrompt || process.env.TASKROUTE_RHIZO_TESTNET !== "true")) {
    if (draft || passage || explanation) return response({ kind: "unavailable", message: "This request needs a text supplier. Rhizo text orders are disabled here.",
      work: { deliverable: textDeliverable, steps: [] }, alternatives: [{ label: "Find text generation suppliers", task: "Find x402 services for text generation" }] });
    return response({ kind: "unavailable", message: chatPrompt
      ? "Rhizo testnet checkout is disabled here." : "Enter a Rhizo prompt of 1 to 1,000 characters." });
  }
  if (!composed && !isChatRequest && /\b(prices?|pricing|market|quote|snapshot|volatility)\b|\/USD\b/i.test(task)) {
    const pairs = requestedMarketPairs(task);
    if (pairs.length > 1) {
      return response({ kind: "invalid", message: "Choose one asset per snapshot.",
        alternatives: pairs.map((pair) => {
          const label = pair.replace("-", "/");
          return { label, task: "Get a current " + label + " market snapshot" };
        }) }, 400);
    }
  }
  const conditionalPlan = composed ? null : planConditionalMarketTask(orderTask);
  if (!composed && acceptsConditionalTask(task) && !conditionalPlan) {
    return response({ kind: "clarify", message: "Specify one BTC/USD threshold in dollars and whether to check above or below.",
      alternatives: [{ label: "Use a conditional BTC/USD check", task: conditionalMarketExample }] });
  }
  const plan = conditionalPlan ?? (briefPair ? {
    pair: briefPair, deliverable: marketBriefDeliverable(briefPair),
    steps: ["Buy and verify a sourced Oracle7 market snapshot", "Send checked market facts to Rhizo for a short explanation",
      "Verify both supplier debits before delivering the combined brief"],
    thresholdDirection: undefined,
  } : isChatRequest || composed ? null : planMarketTask(orderTask));
  if (!scoutbook && !composed && !plan && !chatPrompt) {
    if (/^(?:(?:i (?:need|want)|please do)\s+)?(?:a |one )?(?:short )?(?:text|writing) (?:job|task|request)[.!?]?$/i.test(task.trim())) {
      return response({ kind: "clarify", message: "What text should TaskRoute write? Include the audience, purpose, and tone. For example: Write a short welcome message for new members of our team." });
    }
    if (/^(?:write|draft|compose)\b/i.test(task.trim()) && /\b\d{1,3}[- ]words?\b/i.test(task) &&
        /\b(?:welcome|message|email|note|invitation|intro|blurb|greeting)\b/i.test(task)) {
      return response({ kind: "clarify", message: "TaskRoute can draft short text, but cannot verify an exact word count yet. Remove the word count and describe the audience and tone." });
    }
    const marketQuestion = marketClarification(orderTask);
    if (marketQuestion) return response({ kind: "clarify", ...marketQuestion });
    // No specialised route claimed the work: subcontract open-ended text work to the approved text supplier.
    // The stored task keeps the "Ask Rhizo:" form so existing workers fulfill it unchanged.
    const generalPrompt = mixed ? null : generalTextPrompt(task);
    if (generalPrompt && process.env.TASKROUTE_RHIZO_TESTNET === "true") {
      return quoteRequest({ ...(input as object), task: "Ask Rhizo: " + generalPrompt }, useRemoteCheckout);
    }
    const discovery = discoveryAlternative(task);
    return unavailableWithDiscovery(brief, selectedNetwork, discovery ?? {
      message: "No approved route could fulfill the full request. What result do you need most?",
    });
  }

  const work = mixed?.work ?? composed?.work ?? (scoutbook ? {
    deliverable: "Up to five ranked contests and bounties with source links and reported deadlines",
    steps: ["Purchase the latest Scoutbook opportunities feed", "Check the feed timestamp, filter upcoming deadlines and remove duplicate links"],
  } : plan ? { deliverable: plan.deliverable, steps: plan.steps } : {
    deliverable: textDeliverable,
    steps: ["Confirm buyer payment on Hedera testnet", "Requote and submit the exact prompt to Rhizo",
      "Confirm supplier payment and deliver the answer to the paid order"],
  });
  if (selectedNetwork !== paymentNetwork && !confirmTestnet) {
    const snapshot = plan && !conditionalPlan && !briefPair && !plan.thresholdDirection;
    const message = mixed ? "Combined lookup and paid orders are available on Hedera Testnet only."
      : scoutbook ? "The crypto opportunities shortlist is available on Hedera Testnet only." : snapshot
      ? plan.pair.replace("-", "/") + " snapshots are available on Hedera Testnet only."
      : "This request is available on Hedera Testnet only.";
    return response({ kind: "unavailable", message, work, requiresTestnetConfirmation: true });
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
  let relayPaused = false;
  if (remoteCheckout && (!scoutbookRequired || scoutbookCheckout)) {
    const blocker = scoutbookRequired ? await publicCheckoutBlocker(composed?.requiresRhizo === true, false, composed?.requiresRhizo === true, "scoutbook")
      : mixed ? await publicCheckoutBlocker(mixed.requiresRhizo, false, false, true)
      : composed ? await publicCheckoutBlocker(true, false, true)
      : await publicCheckoutBlocker(isChatRequest || !!briefPair, !!conditionalPlan);
    relayPaused = blocker === "paused";
    if (blocker === null) {
      try {
        return await relayCheckout("/api/quote", undefined,
          JSON.stringify({ task: brief, maxPrice, deadline: delivery, network: selectedNetwork, ...(confirmTestnet && { confirmTestnet }) }));
      } catch {
        // A failed relay can still show supplier terms, but not the buyer price.
      }
    }
  }

  let stage = "supplier";
  try {
    const configuredSeller = checkoutConfigured() && !remoteCheckout
      ? process.env.HEDERA_SELLER_ACCOUNT_ID! : undefined;
    const compositionPricing = composed ? await priceComposedWork(composed.steps) : null;
    if (composed && compositionPricing?.kind === "unavailable") {
      const { unavailableSteps } = compositionPricing;
      const failed = unavailableSteps.length === 1 ? "Step " + unavailableSteps[0] : "Both steps";
      const supplierDiscovery = await findSubcontractLeads(composed.steps, unavailableSteps, selectedNetwork);
      return response({ kind: "unavailable", work, supplierDiscovery,
        message: failed + " could not get eligible supplier terms. No quote was created for the combined job." }, 503);
    }
    const composedOffers = compositionPricing?.offers ?? null;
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
    const supplier = composedOffers ? composedOffers[0].quote
      : scoutbook ? await getScoutbookQuote().catch(() => null)
      : conditionalPlan ? await getSupplierQuote(conditionalPlan.pair).catch(() => null)
      : briefOffers ? briefOffers[0] : routing ? routing.selected : await readRhizoQuote(rhizoProbe).catch(() => null);
    const decision = routing?.decision;
    if (!supplier) {
      const unavailable = scoutbook ? "Scoutbook could not quote the opportunities feed right now. Try again later."
        : conditionalPlan ? "Oracle7 could not quote the confirmation required by your rule. Try again later."
        : isChatRequest ? "Rhizo could not quote this request right now. Try again later."
        : "No eligible supplier can quote this request right now.";
      return response({ kind: "unavailable", message: unavailable + " You have not been charged.",
        work, procurement: decision, ...(conditionalPlan && { conditionalPolicy: conditionalPlan.conditionalVerification }) }, 503);
    }
    if (configuredSeller && (composedOffers?.map(step => step.quote) ?? briefOffers ?? [supplier]).some(offer =>
      offer.payTo === configuredSeller || offer.requirement.extra.feePayer === configuredSeller)) {
      return response({ kind: "unavailable", message: "This seller cannot use the available payment route." });
    }
    const freshnessNote = composedOffers?.some(step => step.quote.provider === "oracle7")
      ? "The market snapshot includes retrieval time. Its source observation time may be unavailable."
      : conditionalPlan
      ? "TaskRoute only reports agreement when both observation times are recent and within 30 seconds. Missing or incompatible observation times lead to review."
      : plan ? (
      supplier.provider === "vouch"
        ? "TaskRoute checks when Vouch aggregated the data. The individual market observation times may be unknown."
        : "TaskRoute reports when it retrieved the data. Oracle7 may omit when the market price was observed, so there is no guaranteed maximum age."
    ) + (plan.thresholdDirection ? " The comparison uses the supplier's reported price." : "") : undefined;
    const sampleCost = BigInt(supplier.costTinybars) +
      (composedOffers ? BigInt(composedOffers[1].quote.costTinybars) : briefOffers ? BigInt(briefOffers[1].costTinybars) : 0n);
    // The public sample checks availability. The quote reserves the maximum allowed Rhizo charge.
    const cost = composedOffers ? composedOffers[0].budget + composedOffers[1].budget
      : briefOffers ? BigInt(briefOffers[0].costTinybars) + rhizoSpendCap
      : supplier.provider === "rhizo" ? rhizoSpendCap : sampleCost;
    stage = "intake";
    const paused = relayPaused || (!!configuredSeller && await checkoutIntakePaused(configuredSeller));
    const ready = configuredSeller && !paused && (!scoutbookRequired || scoutbookCheckout) && (scoutbookRequired
      ? await mixedWorkerReady(configuredSeller, composed?.requiresRhizo === true)
      : mixed ? await mixedWorkerReady(configuredSeller, mixed.requiresRhizo)
      : composed ? await composedWorkerReady(configuredSeller)
      : conditionalPlan ? await conditionalWorkerReady(configuredSeller)
      : await workerReady(configuredSeller, isChatRequest || !!briefOffers));
    const seller = ready ? configuredSeller : null;
    stage = "pricing";
    // Pricing must include observed losses even while checkout is paused or a worker is stale.
    const recent = configuredSeller ? await recentRefundLosses(configuredSeller) : null;
    const risk = recent ? averageRefundLoss(recent.totalLoss, recent.deliveredCount) : 0n;
    const operatingCost = sellerJobCost();
    const operatingCostConfigured = process.env.TASKROUTE_JOB_COST_TINYBARS !== undefined;
    const price = quotePrice(cost, risk, operatingCost);
    const capabilityId = mixed ? mixedWorkId : composed ? composedWorkId : scoutbook ? scoutbookFeed.id :
      conditionalPlan ? conditionalMarket.id : briefOffers ? marketBrief.id : plan ? marketSnapshot.id : rhizoChat.id;
    const base = { kind: "matched", capabilityId, capability: mixed ? "Paid work with lookups" : composed ? "Combined paid work" : scoutbook ? scoutbookFeed.label : conditionalPlan ? conditionalMarket.label : briefOffers ? briefPair + " market brief" : plan ? plan.pair + " market snapshot" : rhizoChat.label,
      format: "Text", supplierMinimum: formatHbar(sampleCost), network,
      supplier: composedOffers ? [...new Set(composedOffers.map(step => ({ oracle7: "Oracle7", vouch: "Vouch", rhizo: "Rhizo", scoutbook: "Scoutbook" })[step.quote.provider]))].join(" and ")
        : briefOffers ? "Oracle7 and Rhizo" : { oracle7: "Oracle7", vouch: "Vouch", rhizo: "Rhizo", scoutbook: "Scoutbook" }[supplier.provider],
      inputSharing: scoutbook ? "TaskRoute reads a shared feed without sending your brief to Scoutbook."
        : composed?.scoutbook && composed.steps[1].inputSource === "prior_text"
        ? "TaskRoute shares only public opportunity titles and dates from the verified shortlist with Rhizo."
        : composedOffers ? composed?.steps[1].inputSource === "prior_text"
        ? "After payment, TaskRoute sends the first step to the text supplier. Its verified result becomes the source for the second step."
        : "TaskRoute sends each text step to its supplier after the buyer payment is verified." : briefOffers ? "TaskRoute shares the checked market pair, price and availability of its observation time with Rhizo."
        : chatPrompt ? "After payment, TaskRoute sends your prompt to Rhizo to generate the answer. Use public or non-sensitive text." : undefined,
      supplierPrice: supplier.provider === "vouch" ? formatAtomicUsdc(supplier.amount) + " test USDC"
        : (composedOffers || conditionalPlan || briefOffers || supplier.provider === "rhizo" ? "Up to " : "") + formatHbar(cost) + " test HBAR",
      supplierPricingNote: mixed ? "Only the paid step carries a supplier cap. TaskRoute runs the lookups before buying that input."
        : composedOffers
        ? "One fixed price covers both required results. Supplier spend is capped separately for each step."
        : conditionalPlan
        ? "The fixed price reserves one Oracle7 purchase. TaskRoute skips that purchase unless the timestamped Kraken trade meets your rule."
        : briefOffers ? "Separate supplier budgets. Oracle7 up to " + formatHbar(BigInt(briefOffers[0].costTinybars)) +
        " test HBAR and Rhizo up to " + formatHbar(rhizoSpendCap) + " test HBAR."
        : chatPrompt ? "The fixed buyer price covers TaskRoute’s maximum supplier spend for this request. Rhizo can quote a different price for your prompt. A charge above this limit is never authorized."
          : undefined,
      conditionalPolicy: conditionalPlan?.conditionalVerification,
      buyerCap: preview ? undefined : formatHbar(budget),
      ...(!remoteCheckout && { estimatedTotal: formatHbar(price) }), work, freshnessNote, procurement: decision,
      ...(!remoteCheckout && { estimate: { operatingCost: formatHbar(operatingCost), operatingCostConfigured,
        refundLoss: formatHbar(risk), contribution: formatHbar(price - cost - operatingCost - risk) } }) };
    if (paused) return response({ ...base, message: remoteCheckout
      ? "New Testnet checkout is paused. Supplier terms are visible, but the buyer price needs the checkout host's refund history."
      : pausedQuoteMessage });
    if (preview) {
      return response({ ...base, message: (scoutbookRequired && !scoutbookCheckout) ? "Price estimate only. Scoutbook checkout is in preview."
        : seller
        ? "Price estimate only. Enter a test HBAR budget to check checkout availability and funding."
        : remoteCheckout
        ? "Supplier terms only. The checkout host is unavailable, so the buyer price and refund allowance cannot be verified. No payment is available."
        : "Price estimate only. Testnet checkout is unavailable here." });
    }
    if (!remoteCheckout && budget < price) {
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
      return response({ ...base, message: scoutbookRequired
        ? "Quote preview only. Scoutbook checkout needs an enabled, compatible worker release."
        : mixed
        ? "Quote preview only. Mixed checkout needs compatible web and worker releases."
        : composed
        ? "Quote preview only. Combined checkout needs compatible web and worker releases."
        : conditionalPlan && (configuredSeller || remoteCheckout)
        ? "Quote preview only. Conditional checkout needs matching web and worker releases."
        : configuredSeller ? "Quote preview only. Checkout is paused while the fulfillment worker is unavailable."
        : remoteCheckout ? "Quote preview only. The checkout release or its funding is temporarily unavailable."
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
      task: (composed ? task : supplierTask).trim(), pair: composed ? "COMPOSED" : scoutbook ? "SCOUTBOOK" : plan?.pair ?? "RHIZO-CHAT", marketPlan: plan ?? undefined, supplierDecision: decision,
      supplierRequestHash: chatPrompt ? rhizoCommitment(chatPrompt) : undefined,
      operatingCost: operatingCostConfigured ? operatingCost.toString() : undefined, refundLoss: risk.toString(), amount: price.toString(), supplierBudget: cost.toString(),
      payTo: seller, feePayer, supplierProvider: supplier.provider,
      supplierOfferAtomic: supplier.provider === "vouch" ? supplier.amount : undefined,
      mixedLookups: mixed?.lookups,
      composedSteps: composedOffers ? [composedOffers[0].stored, composedOffers[1].stored] : undefined,
      subcontractBudgets: briefOffers ? [briefOffers[0].costTinybars, rhizoSpendCap.toString()] : undefined,
      deadlineAt: new Date(now + timeLimits[delivery]),
      expiresAt: new Date(Math.min(now + 100_000, supplier.deadlineMs, briefOffers?.[1].deadlineMs ?? Infinity, composedOffers?.[1].quote.deadlineMs ?? Infinity)),
    });
    return response({ ...base, message: "The worker will recheck supplier terms before each purchase.",
      quote: { id: order.id, amount: formatHbar(price), currency: "HBAR", network, expiresAt: order.expires_at.toISOString(),
        deliveryDeadline: order.deadline_at.toISOString(),
        checkoutPath: checkoutPath(order.id) },
    });
  } catch (error) {
    if (error instanceof CheckoutPaused) {
      return response({ kind: "unavailable", work, message: pausedQuoteMessage }, 503);
    }
    if (error instanceof QuoteCapacityReached) {
      return response({ kind: "unavailable", message: "Too many unpaid quotes are open. Try again shortly. You have not been charged." }, 429);
    }
    console.warn("Testnet quote unavailable.", { stage });
    return response({ kind: "unavailable", work, message: stage === "facilitator"
      ? "The Hedera payment facilitator is temporarily unavailable. You have not been charged."
      : stage === "treasury" ? "TaskRoute could not verify its available funds. Try again shortly. Your wallet has not been charged."
        : "A live testnet quote could not be prepared. Try again shortly. You have not been charged." }, 503);
  }
}
