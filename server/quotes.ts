import { isCapabilityNetwork, paymentNetwork } from "../lib/capabilities";
import { catalogCsv, isCatalogTask } from "./catalog";
import { isNetworkExchangeRateTask, networkExchangeRate } from "./network-exchange-rate";
import { checkoutPath, formatHbar, getFeePayer, network } from "./hedera-payments";
import { checkoutConfigured, issueQuote } from "./orders";
import { getSupplierQuote, pickMarketPair } from "./worker-supplier";

type Input = { task?: unknown; maxPrice?: unknown; deadline?: unknown; network?: unknown };
const timeLimits: Record<string, number> = { asap: 900_000, hour: 3_600_000, today: 28_800_000, tomorrow: 86_400_000 };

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
  const otherNetwork = requestedNetwork === paymentNetwork ? /\bmainnet\b/i : /\btestnet\b/i;
  if (otherNetwork.test(task)) {
    return response({ kind: "invalid", message: "The task names a different network. Select that network and try again." }, 400);
  }
  if (isCatalogTask(task)) {
    try {
      const result = await catalogCsv(requestedNetwork);
      return response({ kind: "catalog", network: requestedNetwork, ...result, message: result.offers +
        " offers listed for " + requestedNetwork.replace("hedera:", "Hedera ") + " by Blocky402. Listing prices and availability may change." });
    } catch {
      return response({ kind: "unavailable", message: "The selected Blocky402 directory did not respond. Try again shortly." }, 503);
    }
  }
  if (isNetworkExchangeRateTask(task)) {
    try {
      const rate = await networkExchangeRate(requestedNetwork);
      return response({ kind: "exchange-rate", network: requestedNetwork, ...rate,
        message: "Hedera uses this rate to convert network fees. Market prices are available through the testnet snapshot." });
    } catch {
      return response({ kind: "unavailable", message: "The selected Hedera Mirror Node did not return a current network rate." }, 503);
    }
  }
  if (requestedNetwork !== paymentNetwork) {
    return response({ kind: "unavailable", message: "Mainnet supports the x402 directory export and Hedera network exchange rate. Paid market snapshots are available on testnet." });
  }
  const budget = parseHbar(maxPrice);
  if (budget <= 0n) {
    return response({ kind: "invalid", message: "For a market snapshot, enter a positive test HBAR budget." }, 400);
  }
  if (typeof deadline !== "string" || !Object.hasOwn(timeLimits, deadline)) {
    return response({ kind: "invalid", message: "Choose a delivery deadline." }, 400);
  }

  const pair = pickMarketPair(task);
  if (!pair) {
    return response({ kind: "unavailable", message: "TaskRoute can quote a USD market snapshot for one asset, export the x402 directory, or look up the Hedera network exchange rate." });
  }

  let stage = "supplier";
  try {
    const supplier = await getSupplierQuote(pair);
    const cost = BigInt(supplier.amount);
    const price = cost + 1_000_000n;
    if (budget < price) {
      return response({ kind: "budget", message: "The fixed price is above your budget. Increase it or change the request." });
    }

    const base = { kind: "matched", capability: pair + " market snapshot", format: "Text", supplierMinimum: formatHbar(cost), network };
    if (!checkoutConfigured()) {
      return response({ ...base, message: "Quote preview only. This environment has no configured Hedera testnet checkout." });
    }

    stage = "facilitator";
    const feePayer = await getFeePayer();
    stage = "storage";
    const now = Date.now();
    const order = await issueQuote({
      task: task.trim(), pair, amount: price.toString(), supplierBudget: cost.toString(),
      payTo: process.env.HEDERA_SELLER_ACCOUNT_ID!, feePayer,
      deadlineAt: new Date(now + timeLimits[deadline]), expiresAt: new Date(Math.min(now + 100_000, supplier.deadlineMs)),
    });
    return response({ ...base, message: "Fixed testnet quote. The worker checks the supplier again before purchase.",
      quote: { id: order.id, amount: formatHbar(price), currency: "HBAR", network, expiresAt: order.expires_at.toISOString(),
        deliveryDeadline: order.deadline_at.toISOString(),
        checkoutPath: checkoutPath(order.id) },
    });
  } catch {
    console.warn("Testnet quote unavailable.", { stage });
    return response({ kind: "unavailable", message: "A live testnet quote could not be prepared. Try again shortly." }, 503);
  }
}
