import { createHash } from "node:crypto";
import { verifyMessage } from "ethers";
import { evmAddress, evmChain, evmHash, evmIntentMessage, evmPaymentData } from "@/lib/evm-checkout";
import { accessToken, findEvmIntent, findOrder, publicOrderStatus, recordEvmPayment, reserveCheckout } from "./orders";
import { krakenAvailable } from "./kraken";
import { orderWorkerReady } from "./worker-readiness";
import { mirrorTransferAmount } from "./worker-supplier";

const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const secretPattern = /^[a-f0-9]{64}$/;
const signaturePattern = /^0x[a-f0-9]{130}$/i;

async function mirrorGet(path: string) {
  const response = await fetch(mirror + path, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(6000) });
  if (response.status === 404) return null;
  if (!response.ok) throw Error("Mirror is unavailable");
  return response.json();
}

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function receipt(order: NonNullable<Awaited<ReturnType<typeof findOrder>>>) {
  const token = accessToken(order);
  return token ? reply({ orderId: order.id, status: publicOrderStatus(order.status), accessToken: token }) :
    reply({ message: "Hedera confirmed this payment. Order access is temporarily unavailable. Keep this payment reference." }, 503);
}

export function validEvmPreparation(id: string, amount: string, body: unknown) {
  if (!body || typeof body !== "object") return null;
  const { from, proof, signature } = body as Record<string, unknown>;
  if (typeof from !== "string" || !evmAddress.test(from) || typeof proof !== "string" || !secretPattern.test(proof) ||
      typeof signature !== "string" || !signaturePattern.test(signature)) return null;
  const buyer = from.toLowerCase();
  try {
    return verifyMessage(evmIntentMessage(id, proof, amount), signature).toLowerCase() === buyer ? { buyer, proof } : null;
  } catch {
    return null;
  }
}

function quoteValue(amount: string) {
  return "0x" + (BigInt(amount) * 10_000_000_000n).toString(16);
}

export async function evmPaymentTerms(id: string) {
  const order = await findOrder(id);
  if (!order) return reply({ message: "Quote not found." }, 404);
  if (order.status !== "quoted" || order.expires_at.getTime() <= Date.now()) {
    return reply({ message: "Find services again for a fresh quote." }, 410);
  }
  if (!await orderWorkerReady(order)) {
    return reply({ message: "Fulfillment is offline. No payment was requested." }, 503);
  }
  const seller = await mirrorGet("/accounts/" + order.pay_to);
  if (seller?.account !== order.pay_to || seller.deleted !== false || !evmAddress.test(seller.evm_address ?? "")) {
    return reply({ message: "MetaMask checkout is unavailable." }, 503);
  }
  return reply({ to: seller.evm_address, value: quoteValue(order.amount) });
}

export async function evmCheckout(request: Request, id: string) {
  const order = await findOrder(id);
  if (!order) return reply({ message: "Quote not found." }, 404);
  const body = await request.json().catch(() => null);
  if (body?.prepare === true) {
    if (order.status !== "quoted" || order.expires_at.getTime() <= Date.now()) {
      return reply({ message: "Find services again for a fresh quote." }, 410);
    }
    const intent = validEvmPreparation(id, order.amount, body);
    if (!intent) return reply({ message: "Confirm the checkout preparation signature in the paying wallet." }, 400);
    if (!await orderWorkerReady(order)) {
      return reply({ message: "Fulfillment is offline. No payment was requested." }, 503);
    }
    const [seller, buyer] = await Promise.all([
      mirrorGet("/accounts/" + order.pay_to),
      mirrorGet("/accounts/" + intent.buyer),
    ]);
    if (!evmAddress.test(seller?.evm_address ?? "")) return reply({ message: "MetaMask checkout is unavailable." }, 503);
    if (!buyer || buyer.deleted !== false || !/^0[.]0[.][1-9][0-9]*$/.test(buyer.account) ||
        buyer.account === order.pay_to || buyer.account === order.fee_payer) {
      return reply({ message: "Use an active Hedera testnet buyer account separate from TaskRoute and its fee payer." }, 400);
    }
    const buyerBalance = mirrorTransferAmount(buyer.balance?.balance);
    if (buyerBalance === null) return evmUnavailable();
    if (buyerBalance < BigInt(order.amount)) {
      return reply({ message: "Add test HBAR to this wallet before preparing payment." }, 409);
    }
    if (order.subcontract_kind === "conditional_market" && !await krakenAvailable()) {
      return reply({ message: "Kraken is temporarily unavailable. No payment was requested." }, 503);
    }
    if (!await reserveCheckout(order, "evm", intent)) {
      return reply({ message: "No checkout was reserved. Finish any pending payment or try a fresh quote in a few minutes." }, 409);
    }
    const reserved = await findEvmIntent(id);
    if (!reserved?.treasury_hold_until || reserved.treasury_hold_until.getTime() <= Date.now()) {
      return reply({ message: "The checkout hold expired before payment. Get a fresh quote." }, 410);
    }
    return reply({
      to: seller.evm_address, value: quoteValue(order.amount),
      expiresAt: reserved.treasury_hold_until.toISOString(),
    });
  }

  if (typeof body?.hash !== "string" || !evmHash.test(body.hash) ||
      typeof body.secret !== "string" || !secretPattern.test(body.secret)) {
    return reply({ message: "A MetaMask payment reference is required." }, 400);
  }
  const hash = body.hash.toLowerCase();
  const proof = createHash("sha256").update(body.secret).digest("hex");
  const fingerprint = "evm:" + hash + ":" + proof;
  if (order.status !== "quoted" && order.payment_fingerprint === fingerprint) return receipt(order);

  const intent = await findEvmIntent(id);
  if (intent?.treasury_method !== "evm" || (intent.evm_intent_proof && intent.evm_intent_proof !== proof)) {
    return reply({ message: "The recovery reference does not match the prepared checkout." }, 422);
  }
  const payment = await mirrorGet("/contracts/results/" + hash);
  if (!payment) return reply({ message: "Hedera is indexing the payment." }, 425);
  if (payment.hash !== hash || payment.result !== "SUCCESS" || payment.status !== "0x1" ||
      payment.child !== false || payment.chain_id !== evmChain || String(payment.amount) !== order.amount ||
      payment.function_parameters !== evmPaymentData(id, proof) ||
      typeof payment.from !== "string" || !evmAddress.test(payment.from) || !evmAddress.test(payment.to ?? "") ||
      typeof payment.timestamp !== "string" || !/^\d{9,11}\.\d{9}$/.test(payment.timestamp)) {
    return reply({ message: "This transaction does not match your MetaMask checkout." }, 422);
  }
  const from = payment.from.toLowerCase();
  // Hedera may index the Ethereum sender under its numeric (long-zero) address.
  // Resolve the signed preparation alias and the indexed sender independently.
  const preparedAddress = intent.evm_buyer;
  const differs = preparedAddress !== null && preparedAddress !== from;
  const [buyer, seller, records, preparedBuyer] = await Promise.all([
    mirrorGet("/accounts/" + from),
    mirrorGet("/accounts/" + order.pay_to),
    mirrorGet("/transactions?timestamp=" + payment.timestamp),
    differs ? mirrorGet("/accounts/" + preparedAddress) : null,
  ]);
  if (differs && buyer && preparedBuyer && preparedBuyer.account !== buyer.account) {
    return reply({ message: "This transaction did not come from the prepared wallet." }, 422);
  }
  if (!buyer || (differs && !preparedBuyer) || !seller || !Array.isArray(records?.transactions) || !records.transactions.length) {
    return reply({ message: "Hedera is indexing the payment." }, 425);
  }
  const tx = records.transactions.find((item: { name?: string; result?: string; nonce?: number; consensus_timestamp?: string }) =>
    item.name === "ETHEREUMTRANSACTION" && item.result === "SUCCESS" && item.nonce === 0 &&
    item.consensus_timestamp === payment.timestamp);
  if (!/^0[.]0[.][1-9][0-9]*$/.test(buyer.account) || buyer.account === order.pay_to || buyer.account === order.fee_payer ||
      seller.evm_address?.toLowerCase() !== payment.to.toLowerCase() ||
      !/^0[.]0[.]\d+-\d+-\d+$/.test(tx?.transaction_id ?? "") || !Array.isArray(tx.transfers) ||
      !tx.transfers.some((transfer: { account: string; amount: number }) =>
        transfer.account === order.pay_to && String(transfer.amount) === order.amount) ||
      !tx.transfers.some((transfer: { account: string; amount: number }) =>
        transfer.account === buyer.account && Number.isSafeInteger(transfer.amount) &&
        BigInt(transfer.amount) <= -BigInt(order.amount))) {
    return reply({ message: "Hedera did not confirm the buyer and seller transfer." }, 422);
  }
  const paid = await recordEvmPayment({
    id, seller: order.pay_to, buyer: buyer.account, preparedAddress, transaction: tx.transaction_id, hash, proof, consensusAt: payment.timestamp,
  });
  if (!paid) return reply({ message: "This quote or payment was already used. Keep the original transaction reference." }, 409);
  if (paid.kind === "unmatched") {
    return reply({
      kind: "unmatched",
      transaction: paid.transaction,
      message: "TaskRoute confirmed an additional transfer and recorded it for review. This will not start another order. Keep this reference and do not send another payment.",
    }, 409);
  }
  return receipt(paid.order);
}

export function evmUnavailable() {
  return reply({ message: "Hedera verification is temporarily unavailable. If you already paid, check the same transaction." }, 503);
}
