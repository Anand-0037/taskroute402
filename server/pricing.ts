import { minimumMargin, sellerJobCost } from "./treasury";

export function averageRefundLoss(totalLoss: bigint, settledCount: bigint) {
  return settledCount > 0n ? (totalLoss + settledCount - 1n) / settledCount : 0n;
}

export function quotePrice(supplierCost: bigint, expectedRefundLoss: bigint, operatingCost = sellerJobCost()) {
  const successfulDeliveryCost = supplierCost + operatingCost;
  const percentageMargin = (successfulDeliveryCost + 4n) / 5n;
  const margin = percentageMargin > minimumMargin ? percentageMargin : minimumMargin;
  return successfulDeliveryCost + expectedRefundLoss + margin;
}
