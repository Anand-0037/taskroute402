import { isCapabilityNetwork, paymentNetwork } from "../lib/capabilities";
import { catalogCsv, catalogTaskQuery, searchCatalog } from "./catalog";
import { isNetworkExchangeRateTask, networkExchangeRate } from "./network-exchange-rate";
import { checkoutPath, formatHbar, getFeePayer, network } from "./hedera-payments";
import { checkoutConfigured, issueQuote, recentRefundLosses, treasuryCanQuote } from "./orders";
import { averageRefundLoss, quotePrice } from "./pricing";
import { planMarketTask } from "./market-task";
import { selectSupplierRoute } from "./supplier-routing";
import { workerReady } from "./worker-readiness";
import { sellerJobCost } from "./treasury";
import { readRhizoQuote, rhizoCommitment, rhizoProbe, rhizoPrompt } from "./rhizo";

type Input = { task?: unknown; maxPrice?: unknown; deadline?: unknown; network?: unknown };
const timeLimits: Record<string, number> = { asap: 900_000, hour: 3_600_000, today: 28_800_000, tomorrow: 86_400_000 };

function formatAtomicUsdc(amount: string) {
  return (Number(amount) / 1_000_000).toFixed(6).replace(/0+$/, "");
}

function response(value: object, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

export function parseHbar(value: unknown) {
  if (typeof value !== "string" || !/^\d{1,6}(\.\d{1,8})?$/.test(value)) return 0n;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
}

export async function quoteRequest(input: unknown) {
  const { task, maxPrice, deadline, network: requestedNetwork = paymentNetwork } =
    (typeof input === "object" && input !== null ? input : {}) as Input;
  if (!isCapabilityNetwork(requestedNetwork)) {
    return response({ kind: "invalid", message: "Choose Hedera testnet or mainnet." }, 400);
  }
  if (typeof task !== "string" || task.trim().length < 8 || task.length > 1500) {
    return response({ kind: "invalid", message: "Enter a task between 8 and 1500 characters." }, 400);
  }
  const isChatRequest = /^\s*(?:ask rhizo|rhizo chat)\s*:/i.test(task);
  const otherNetwork = requestedNetwork === paymentNetwork ? /\bmainnet\b/i : /\btestnet\b/i;
  if (!isChatRequest && otherNetwork.test(task)) {
    return response({ kind: "invalid", message: "The task names a different network. Select that network and try again." }, 400);
  }
  const catalog = isChatRequest ? null : catalogTaskQuery(task);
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
  if (!isChatRequest && isNetworkExchangeRateTask(task)) {
    try {
      const rate = await networkExchangeRate(requestedNetwork);
      return response({ kind: "exchange-rate", network: requestedNetwork, ...rate,
        message: "Hedera uses this rate to convert network fees. Market prices are available through the testnet snapshot." });
    } catch {
      return response({ kind: "unavailable", message: "The selected Hedera Mirror Node did not return a current network rate." }, 503);
    }
  }
  if (requestedNetwork !== paymentNetwork) {
    return response({ kind: "unavailable", message: "Mainnet supports the x402 directory export and Hedera network exchange rate. Paid checkout is available only on testnet." });
  }
  const budget = parseHbar(maxPrice);
  if (budget <= 0n) {
    return response({ kind: "invalid", message: "For a paid job, enter a positive test HBAR budget." }, 400);
  }
  if (typeof deadline !== "string" || !Object.hasOwn(timeLimits, deadline)) {
    return response({ kind: "invalid", message: "Choose a delivery deadline." }, 400);
  }

  const chatPrompt = rhizoPrompt(task);
  if (isChatRequest && (!chatPrompt || process.env.TASKROUTE_RHIZO_TESTNET !== "true")) {
    return response({ kind: "unavailable", message: chatPrompt
      ? "Rhizo testnet checkout is disabled here." : "Enter a Rhizo prompt of 1 to 1,000 characters." });
  }
  const plan = isChatRequest ? null : planMarketTask(task);
  if (!plan && !chatPrompt) {
    return response({ kind: "unavailable", message: "TaskRoute can quote a USD market snapshot for one asset, export the x402 directory, or look up the Hedera network exchange rate." });
  }

  let stage = "supplier";
  try {
    const configuredSeller = checkoutConfigured() ? process.env.HEDERA_SELLER_ACCOUNT_ID! : undefined;
    const routing = plan ? await selectSupplierRoute(plan.pair, { seller: configuredSeller }) : null;
    const supplier = routing ? routing.selected : await readRhizoQuote(rhizoProbe);
    const decision = routing?.decision;
    const work = plan ? { deliverable: plan.deliverable, steps: plan.steps } : {
      deliverable: "One short text answer from Rhizo",
      steps: ["Confirm buyer payment on Hedera testnet", "Requote and submit the exact prompt to Rhizo",
        "Confirm supplier payment and deliver the answer to the paid order"],
    };
    if (!supplier) {
      return response({ kind: "unavailable", message: "No eligible supplier can quote this request right now. You have not been charged.",
        work, procurement: decision }, 503);
    }
    if (configuredSeller && (supplier.payTo === configuredSeller || supplier.requirement.extra.feePayer === configuredSeller)) {
      return response({ kind: "unavailable", message: "This seller cannot use the available payment route." });
    }
    const cost = BigInt(supplier.costTinybars);
    const seller = configuredSeller && await workerReady(configuredSeller, isChatRequest) ? configuredSeller : null;
    stage = "pricing";
    const recent = seller ? await recentRefundLosses(seller) : null;
    const risk = recent ? averageRefundLoss(recent.totalLoss, recent.settledCount) : 0n;
    const operatingCost = sellerJobCost();
    const operatingCostConfigured = process.env.TASKROUTE_JOB_COST_TINYBARS !== undefined;
    const price = quotePrice(cost, risk, operatingCost);
    const base = { kind: "matched", capability: plan ? plan.pair + " market snapshot" : "Rhizo chat", format: "Text", supplierMinimum: formatHbar(cost), network,
      supplier: { oracle7: "Oracle7", vouch: "Vouch", rhizo: "Rhizo" }[supplier.provider],
      inputSharing: chatPrompt ? "After payment, TaskRoute sends your prompt to Rhizo to generate the answer. Use public or non-sensitive text." : undefined,
      supplierPrice: supplier.provider === "vouch" ? formatAtomicUsdc(supplier.amount) + " test USDC" : formatHbar(cost) + " test HBAR",
      buyerCap: formatHbar(budget), work, procurement: decision,
      estimate: { operatingCost: formatHbar(operatingCost), operatingCostConfigured, refundLoss: formatHbar(risk),
        contribution: formatHbar(price - cost - operatingCost - risk) } };
    if (budget < price) {
      return response({ ...base, kind: "budget", message: "The estimated order price of " + formatHbar(price) +
        " test HBAR is above your " + base.buyerCap + " test HBAR cap." });
    }
    if (!seller) {
      return response({ ...base, message: configuredSeller ? "Quote preview only. Checkout is paused while the fulfillment worker is unavailable."
        : "Quote preview only. This environment has no configured Hedera testnet checkout." });
    }

    stage = "treasury";
    if (!await treasuryCanQuote(seller, price.toString(), cost.toString(), operatingCost)) {
      return response({ ...base, kind: "unavailable", message: "TaskRoute cannot reserve sufficient funds for this job. You have not been charged." });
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
      deadlineAt: new Date(now + timeLimits[deadline]), expiresAt: new Date(Math.min(now + 100_000, supplier.deadlineMs)),
    });
    return response({ ...base, message: "The worker will recheck the selected supplier terms before buying.",
      quote: { id: order.id, amount: formatHbar(price), currency: "HBAR", network, expiresAt: order.expires_at.toISOString(),
        deliveryDeadline: order.deadline_at.toISOString(),
        checkoutPath: checkoutPath(order.id) },
    });
  } catch {
    console.warn("Testnet quote unavailable.", { stage });
    return response({ kind: "unavailable", message: "A live testnet quote could not be prepared. Try again shortly." }, 503);
  }
}
