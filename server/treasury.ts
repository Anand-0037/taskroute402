export const maximumRefundFee = 5_000_000n;
export const minimumMargin = 500_000n;

export function sellerJobCost() {
  const amount = process.env.TASKROUTE_JOB_COST_TINYBARS ?? "0";
  if (!/^\d{1,12}$/.test(amount)) throw Error("Invalid seller job cost");
  return BigInt(amount);
}

export function minimumContribution(deliveryCost: bigint) {
  const percentage = (deliveryCost + 4n) / 5n;
  return percentage > minimumMargin ? percentage : minimumMargin;
}

export function orderReserve(price: string, supplierBudget: string, operatingCost = sellerJobCost()) {
  // Keep enough to cover a full refund even if the supplier was already paid.
  return BigInt(price) + BigInt(supplierBudget) + operatingCost + maximumRefundFee;
}

export function canAffordOrder(balance: bigint, committed: bigint, price: string, supplierBudget: string,
  operatingCost = sellerJobCost(), refundLoss = 0n) {
  // Keep the quoted refund-loss allowance and margin when rechecking current costs at checkout.
  const deliveryCost = BigInt(supplierBudget) + operatingCost;
  return BigInt(price) - deliveryCost - refundLoss >= minimumContribution(deliveryCost) &&
    balance >= committed + orderReserve(price, supplierBudget, operatingCost);
}

export async function readSellerBalance(seller: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!/^0\.0\.[1-9]\d*$/.test(seller)) throw Error("Invalid testnet seller account");
  const timeout = AbortSignal.timeout(3500);
  const response = await fetch("https://testnet.mirrornode.hedera.com/api/v1/accounts/" + seller, {
    cache: "no-store", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw Error("Cannot verify the testnet treasury balance");
  const account = await response.json();
  const balance = account?.balance?.balance;
  if (account?.account !== seller || account.deleted !== false || !Number.isSafeInteger(balance) || balance < 0) {
    throw Error("Cannot verify the testnet treasury balance");
  }
  return BigInt(balance);
}
