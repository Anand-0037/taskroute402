import { createHash } from "node:crypto";
import { evmAddress, evmChain, evmHash, evmPaymentData } from "@/lib/evm-checkout";
import { accessToken, findOrder, recordEvmPayment } from "./orders";

const mirror = "https://testnet.mirrornode.hedera.com/api/v1";

async function mirrorGet(path: string) {
  const response = await fetch(mirror + path, { cache: "no-store", signal: AbortSignal.timeout(6000) });
  if (response.status === 404) return null;
  if (!response.ok) throw Error("Mirror is unavailable");
  return response.json();
}

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function evmCheckout(request: Request, id: string) {
  const order = await findOrder(id);
  if (!order) return reply({ message: "Quote not found." }, 404);
  const body = await request.json().catch(() => null);
  if (body?.prepare === true) {
    if (order.status !== "quoted" || order.expires_at.getTime() <= Date.now()) {
      return reply({ message: "Find services again for a fresh quote." }, 410);
    }
    const seller = await mirrorGet("/accounts/" + order.pay_to);
    if (!evmAddress.test(seller?.evm_address ?? "")) return reply({ message: "MetaMask checkout is unavailable." }, 503);
    return reply({ to: seller.evm_address, value: "0x" + (BigInt(order.amount) * 10_000_000_000n).toString(16) });
  }

  if (typeof body?.hash !== "string" || !evmHash.test(body.hash) ||
      typeof body.secret !== "string" || !/^[a-f0-9]{64}$/.test(body.secret)) {
    return reply({ message: "A MetaMask payment reference is required." }, 400);
  }
  const hash = body.hash.toLowerCase();
  const proof = createHash("sha256").update(body.secret).digest("hex");
  const fingerprint = "evm:" + hash + ":" + proof;
  if (order.status !== "quoted") {
    if (order.payment_fingerprint !== fingerprint) return reply({ message: "This order already has a payment." }, 409);
    return reply({ orderId: id, status: order.status, accessToken: accessToken(order) });
  }

  const payment = await mirrorGet("/contracts/results/" + hash);
  if (!payment) return reply({ message: "Hedera is indexing the payment." }, 425);
  if (payment.hash !== hash || payment.result !== "SUCCESS" || payment.status !== "0x1" ||
      payment.child !== false || payment.chain_id !== evmChain || String(payment.amount) !== order.amount ||
      payment.function_parameters !== evmPaymentData(id, proof) ||
      !evmAddress.test(payment.from ?? "") || !evmAddress.test(payment.to ?? "") ||
      typeof payment.timestamp !== "string" || !/^\d+\.\d{9}$/.test(payment.timestamp)) {
    return reply({ message: "This transaction does not match your MetaMask checkout." }, 422);
  }
  const [buyer, seller, records] = await Promise.all([
    mirrorGet("/accounts/" + payment.from),
    mirrorGet("/accounts/" + order.pay_to),
    mirrorGet("/transactions?timestamp=" + payment.timestamp),
  ]);
  if (!buyer || !seller || !records?.transactions?.length) return reply({ message: "Hedera is indexing the payment." }, 425);
  const tx = records.transactions.find((item: { name?: string; result?: string }) =>
    item.name === "ETHEREUMTRANSACTION" && item.result === "SUCCESS");
  if (!/^0\.0\.[1-9]\d*$/.test(buyer.account) || buyer.account === order.pay_to || buyer.account === order.fee_payer ||
      seller.evm_address?.toLowerCase() !== payment.to.toLowerCase() ||
      !/^0\.0\.\d+-\d+-\d+$/.test(tx?.transaction_id ?? "") ||
      !tx.transfers?.some((transfer: { account: string; amount: number }) =>
        transfer.account === order.pay_to && String(transfer.amount) === order.amount)) {
    return reply({ message: "Hedera did not confirm the buyer and seller transfer." }, 422);
  }

  // Record an exact late transfer too. The worker skips procurement and routes expired orders to refund.
  const paid = await recordEvmPayment(id, buyer.account, tx.transaction_id, fingerprint);
  if (!paid || paid.payment_fingerprint !== fingerprint) return reply({ message: "This quote or payment was already used." }, 409);
  return reply({ orderId: id, status: paid.status, accessToken: accessToken(paid) });
}

export function evmUnavailable() {
  return reply({ message: "Hedera verification is temporarily unavailable. Retry the same payment." }, 503);
}
