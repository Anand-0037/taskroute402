import { createHash } from "node:crypto";
import { verifyMessage } from "ethers";
import { evmAddress, evmChain, evmHash, evmIntentMessage, evmPaymentData } from "../lib/evm-checkout";
import { accessToken, checkoutIntakePaused, CheckoutPaused,
  findEvmIntent, findOrder, publicOrderStatus, recordEvmPayment, reserveCheckout } from "./orders";
import { krakenAvailable } from "./kraken";
import { readBoundedJson } from "./request-json";
import { orderWorkerReady } from "./worker-readiness";
import { mirrorTransferAmount, supplierTransactionKey } from "./worker-supplier";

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

export function evmCheckoutPaused() {
  return reply({ message: "New checkout is paused. Existing MetaMask payments can still be recovered." }, 503);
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
  if (await checkoutIntakePaused(order.pay_to)) return evmCheckoutPaused();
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
  const parsed = await readBoundedJson(request);
  if (parsed.status !== 200) return reply({ message: parsed.message }, parsed.status);
  const order = await findOrder(id);
  if (!order) return reply({ message: "Quote not found." }, 404);
  const body = parsed.value;
  if (body?.prepare === true) {
    if (order.status !== "quoted" || order.expires_at.getTime() <= Date.now()) {
      return reply({ message: "Find services again for a fresh quote." }, 410);
    }
    if (await checkoutIntakePaused(order.pay_to)) return evmCheckoutPaused();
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
    try {
      if (!await reserveCheckout(order, "evm", intent)) {
        return reply({ message: "No checkout was reserved. Finish any pending payment or try a fresh quote in a few minutes." }, 409);
      }
    } catch (error) {
      if (error instanceof CheckoutPaused) return evmCheckoutPaused();
      throw error;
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
  const recorded = await recordIndexedDeposit(order, payment, hash, proof, intent.evm_buyer);
  if ("error" in recorded) return reply({ message: recorded.error,
    ...("paymentState" in recorded && { paymentState: recorded.paymentState }),
  }, recorded.status);
  const paid = recorded.paid;
  if (paid.kind === "unmatched") {
    return reply({
      kind: "unmatched",
      transaction: paid.transaction,
      message: "TaskRoute confirmed an additional transfer and recorded it for review. This will not start another order. Keep this reference and do not send another payment.",
    }, 409);
  }
  return receipt(paid.order);
}

async function recordIndexedDeposit(order: NonNullable<Awaited<ReturnType<typeof findOrder>>>, payment: Awaited<ReturnType<typeof mirrorGet>>,
  hash: string, proof: string, preparedAddress: string | null, expectedTransaction?: string) {
  if (!payment) return { error: "Hedera is indexing the payment.", status: 425 } as const;
  const reverted = payment.result === "CONTRACT_REVERT_EXECUTED" && payment.status === "0x0";
  const succeeded = payment.result === "SUCCESS" && payment.status === "0x1";
  if (typeof payment.hash !== "string" || payment.hash.toLowerCase() !== hash || (!succeeded && !reverted) ||
      payment.child !== false || payment.chain_id !== evmChain || String(payment.amount) !== order.amount ||
      payment.function_parameters !== evmPaymentData(order.id, proof) ||
      typeof payment.from !== "string" || !evmAddress.test(payment.from) || !evmAddress.test(payment.to ?? "") ||
      typeof payment.timestamp !== "string" || !/^\d{9,11}\.\d{9}$/.test(payment.timestamp)) {
    return { error: "This transaction does not match your MetaMask checkout.", status: 422 } as const;
  }
  const from = payment.from.toLowerCase();
  // Hedera may index the Ethereum sender under its numeric (long-zero) address.
  // Resolve the signed preparation alias and the indexed sender independently.
  const differs = preparedAddress !== null && preparedAddress !== from;
  const [buyer, seller, records, preparedBuyer] = await Promise.all([
    mirrorGet("/accounts/" + from),
    mirrorGet("/accounts/" + order.pay_to),
    mirrorGet("/transactions?timestamp=" + payment.timestamp),
    differs ? mirrorGet("/accounts/" + preparedAddress) : null,
  ]);
  if (differs && buyer && preparedBuyer && preparedBuyer.account !== buyer.account) {
    return { error: "This transaction did not come from the prepared wallet.", status: 422 } as const;
  }
  if (!buyer || (differs && !preparedBuyer) || !seller || !Array.isArray(records?.transactions) || !records.transactions.length) {
    return { error: "Hedera is indexing the payment.", status: 425 } as const;
  }
  const matches = records.transactions.filter((item: { name?: string; result?: string; nonce?: number; consensus_timestamp?: string }) =>
    item.name === "ETHEREUMTRANSACTION" && item.result === payment.result && item.nonce === 0 &&
    item.consensus_timestamp === payment.timestamp);
  const [tx] = matches;
  if (matches.length !== 1 || (expectedTransaction && tx?.transaction_id !== expectedTransaction)) {
    return { error: "Hedera did not confirm the exact indexed transaction.", status: 422 } as const;
  }
  if (!/^0[.]0[.][1-9][0-9]*$/.test(buyer.account) || buyer.account === order.pay_to || buyer.account === order.fee_payer ||
      seller.account !== order.pay_to || seller.evm_address?.toLowerCase() !== payment.to.toLowerCase() ||
      !/^0[.]0[.]\d+-\d+-\d+$/.test(tx?.transaction_id ?? "") || !Array.isArray(tx.transfers)) {
    return { error: "Hedera did not confirm the buyer and seller transfer.", status: 422 } as const;
  }
  if (reverted) {
    // Keep the original lease to reconcile any distinct deposit. Only this identified hash failed.
    const noSellerCredit = tx.transfers.every((transfer: { account?: unknown; amount?: unknown } | null) =>
      typeof transfer?.account === "string" &&
      (transfer.account !== order.pay_to || (typeof transfer.amount === "number" &&
        Number.isSafeInteger(transfer.amount) && transfer.amount <= 0)));
    if (preparedAddress && noSellerCredit) {
      return { error: "Hedera rejected this transfer before paying TaskRoute. Network fees may apply.",
        status: 422, paymentState: "failed-no-transfer" } as const;
    }
    return { error: "Hedera could not establish whether this checkout received payment.", status: 422 } as const;
  }
  if (!tx.transfers.some((transfer: { account: string; amount: number }) =>
        transfer.account === order.pay_to && String(transfer.amount) === order.amount) ||
      !tx.transfers.some((transfer: { account: string; amount: number }) =>
        transfer.account === buyer.account && Number.isSafeInteger(transfer.amount) &&
        BigInt(transfer.amount) <= -BigInt(order.amount))) {
    return { error: "Hedera did not confirm the buyer and seller transfer.", status: 422 } as const;
  }
  const paid = await recordEvmPayment({
    id: order.id, seller: order.pay_to, buyer: buyer.account, preparedAddress, transaction: tx.transaction_id, hash, proof, consensusAt: payment.timestamp,
  });
  return paid ? { paid } as const : {
    error: "This quote or payment was already used. Keep the original transaction reference.", status: 409,
  } as const;
}

const depositData = /^0x7461736b726f757465([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})([0-9a-f]{64})$/;

// Operator use only. Validate both the on-chain payment and the original wallet-bound preparation.
export async function recoverEvmDeposit(seller: string, reference: string) {
  const expectedTransaction = evmHash.test(reference) ? undefined : supplierTransactionKey(reference);
  const lookup = expectedTransaction ?? reference.toLowerCase();
  if (!evmHash.test(lookup) && !expectedTransaction) throw Error("Use a Hedera transaction ID or MetaMask transaction hash.");
  const payment = await mirrorGet("/contracts/results/" + lookup);
  const hash = typeof payment?.hash === "string" ? payment.hash.toLowerCase() : "";
  const tag = typeof payment?.function_parameters === "string" && depositData.exec(payment.function_parameters);
  if (!tag || !evmHash.test(hash) || (!expectedTransaction && hash !== lookup)) {
    throw Error("No indexed TaskRoute MetaMask deposit matches that reference.");
  }
  const id = tag.slice(1, 6).join("-");
  const proof = tag[6];
  const [order, intent] = await Promise.all([findOrder(id), findEvmIntent(id)]);
  if (!order || order.pay_to !== seller || intent?.treasury_method !== "evm" || intent.evm_intent_proof !== proof ||
      !intent.evm_buyer || !evmAddress.test(intent.evm_buyer)) {
    throw Error("No wallet-bound preparation matches this seller and payment.");
  }
  const recorded = await recordIndexedDeposit(order, payment, hash, proof, intent.evm_buyer, expectedTransaction ?? undefined);
  if ("error" in recorded) throw Error(recorded.error);
  return recorded.paid.kind === "unmatched" ? { ...recorded.paid, orderId: id } : {
    kind: "order", orderId: id, transaction: recorded.paid.order.payment_tx, status: publicOrderStatus(recorded.paid.order.status),
  };
}

export async function inspectEvmDeposits(seller: string, from: string, to: string) {
  if (!/^0[.]0[.][1-9][0-9]*$/.test(seller)) throw Error("Use a valid Hedera testnet seller account.");
  const utc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (!utc.test(from) || !utc.test(to) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 86_400_000) {
    throw Error("Choose a UTC window of up to 24 hours. Use YYYY-MM-DDTHH:MM:SSZ.");
  }
  const params = new URLSearchParams({ "account.id": seller, type: "credit", transactiontype: "ETHEREUMTRANSACTION",
    result: "success", order: "asc", limit: "100" });
  params.append("timestamp", "gte:" + start / 1000);
  params.append("timestamp", "lt:" + end / 1000);
  const result = await mirrorGet("/transactions?" + params);
  if (!Array.isArray(result?.transactions)) throw Error("Mirror Node did not return a transaction list.");
  const indexed: { name?: unknown; result?: unknown; nonce?: unknown; consensus_timestamp?: unknown;
    transaction_id?: unknown; transfers?: { account?: unknown; amount?: unknown }[] }[] = result.transactions;
  const deposits = indexed.flatMap(row => {
    const amount = mirrorTransferAmount(Array.isArray(row?.transfers)
      ? row.transfers.find(item => item?.account === seller)?.amount : null);
    const transaction = typeof row?.transaction_id === "string" && supplierTransactionKey(row.transaction_id);
    return row?.name === "ETHEREUMTRANSACTION" && row.result === "SUCCESS" && row.nonce === 0 &&
      transaction && amount !== null && amount > 0n && typeof row.consensus_timestamp === "string"
      ? [{ transaction, amountTinybars: amount.toString(), consensusAt: row.consensus_timestamp }] : [];
  });
  return { deposits, truncated: typeof result.links?.next === "string" };
}

export function evmReceiptMessage(origin: string, id: string, transaction: string, issuedAt: string) {
  return ["TaskRoute 402 private receipt recovery", "This signature does not move funds.",
    "Origin: " + origin, "Order: " + id, "Hedera testnet transaction: " + transaction, "Issued at: " + issuedAt].join("\n");
}

export function verifyEvmReceiptProof(wallet: string, origin: string, id: string, transaction: string, issuedAt: string,
  signature: string, now = Date.now()) {
  const issued = Date.parse(issuedAt);
  if (!Number.isFinite(issued) || new Date(issued).toISOString() !== issuedAt || issued > now ||
      now - issued >= 300_000 || !signaturePattern.test(signature)) return false;
  try {
    return verifyMessage(evmReceiptMessage(origin, id, transaction, issuedAt), signature).toLowerCase() === wallet.toLowerCase();
  } catch {
    return false;
  }
}

export function evmUnavailable() {
  return reply({ message: "Hedera verification is temporarily unavailable. If you already paid, check the same transaction." }, 503);
}
