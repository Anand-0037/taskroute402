import { minimumContribution, sellerJobCost } from "./treasury";

export function averageRefundLoss(totalLoss: bigint, deliveredCount: bigint) {
  // Only deliveries earn revenue. Until there is one, the next delivery has to cover the observed loss.
  const revenueOrders = deliveredCount > 0n ? deliveredCount : 1n;
  return (totalLoss + revenueOrders - 1n) / revenueOrders;
}

export function quotePrice(supplierCost: bigint, expectedRefundLoss: bigint, operatingCost = sellerJobCost()) {
  const successfulDeliveryCost = supplierCost + operatingCost;
  return successfulDeliveryCost + expectedRefundLoss + minimumContribution(successfulDeliveryCost);
}
