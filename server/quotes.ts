import { isTestnetCatalogTask, testnetCatalogCsv } from "./catalog";
import { checkoutPath, formatHbar, getFeePayer, network } from "./hedera-payments";
import { checkoutConfigured, issueQuote } from "./orders";
import { getSupplierQuote, pickMarketPair } from "./worker-supplier";

type Input = { task?: unknown; maxPrice?: unknown; deadline?: unknown };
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
  const { task, maxPrice, deadline } = (typeof input === "object" && input !== null ? input : {}) as Input;
  if (typeof task === "string" && task.trim().length >= 8 && task.length <= 1500 && isTestnetCatalogTask(task)) {
    try {
      const result = await testnetCatalogCsv();
      return response({ kind: "catalog", ...result, message: result.offers +
        " offers listed for Hedera testnet by Blocky402. Listing prices and availability may change." });
    } catch {
      return response({ kind: "unavailable", message: "The Blocky402 directory did not respond. Try the CSV request again." }, 503);
    }
  }
  const budget = parseHbar(maxPrice);
  if (typeof task !== "string" || task.trim().length < 8 || task.length > 1500 || budget <= 0n) {
    return response({ kind: "invalid", message: "For a market snapshot, enter a task and a positive test HBAR budget." }, 400);
  }
  if (typeof deadline !== "string" || !Object.hasOwn(timeLimits, deadline)) {
    return response({ kind: "invalid", message: "Choose a delivery deadline." }, 400);
  }

  const pair = pickMarketPair(task);
  if (!pair) {
    return response({ kind: "unavailable", message: "TaskRoute can check a current USD market snapshot for one asset or export the Hedera testnet x402 catalog as CSV." });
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
