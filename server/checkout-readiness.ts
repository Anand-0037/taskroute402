import { checkoutConfigured, treasuryCanQuote } from "./orders";
import { minimumMargin, sellerJobCost } from "./treasury";
import { workerReady } from "./worker-readiness";

export async function checkoutBlocker() {
  if (!checkoutConfigured()) return "configuration";
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID!;
  if (!await workerReady(seller)) return "worker";

  try {
    // This is a lower bound. Every new quote still checks its supplier and full reserve.
    const operatingCost = sellerJobCost();
    const priceFloor = (minimumMargin + operatingCost).toString();
    return await treasuryCanQuote(seller, priceFloor, "0", operatingCost) ? null : "reserve";
  } catch {
    return "reserve_unverified";
  }
}
