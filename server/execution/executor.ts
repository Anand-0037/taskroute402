import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { createClientHederaSigner, PrivateKey, Transaction, TransferTransaction } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { decodeX402Header, supplierAsset, supplierNetwork, supplierTransactionKey } from "../worker-supplier";
import { supplierPurchaseTimeoutMs } from "../worker-timing";

export type WorkerWallet = { account: string; key: PrivateKey };
type SupplierPayment = {
  endpoint: string; asset: string; amount: string; payTo: string; deadlineMs: number;
  network: typeof supplierNetwork; paymentRequired: PaymentRequired; requirement: PaymentRequirements;
};
type ApprovedRequest = { method: "POST"; body: string } | { method: "GET" };

export async function prepareSupplierPayment(wallet: WorkerWallet, quote: SupplierPayment, request: ApprovedRequest,
  maxResultBytes = 16_384) {
  if (!Number.isSafeInteger(maxResultBytes) || maxResultBytes < 1 || maxResultBytes > 96 * 1024) {
    throw Error("Invalid supplier result size limit.");
  }
  if (quote.network !== supplierNetwork || quote.requirement.network !== supplierNetwork ||
      quote.requirement.scheme !== "exact" || quote.requirement.amount !== quote.amount ||
      quote.requirement.asset !== quote.asset || quote.requirement.payTo !== quote.payTo ||
      quote.payTo === wallet.account || quote.requirement.extra.feePayer === wallet.account ||
      Date.now() >= quote.deadlineMs) throw Error("Supplier payment policy does not allow this quote.");
  const signer = createClientHederaSigner(wallet.account, wallet.key, { network: supplierNetwork });
  const client = new x402HTTPClient(new x402Client().register(supplierNetwork, new ExactHederaScheme(signer))
    .setSpendControls({ allowedAssets: [{ network: supplierNetwork, asset: quote.asset, maxAmountPerPayment: quote.amount }] }));
  if (quote.paymentRequired.x402Version !== 2 || quote.paymentRequired.accepts.length !== 1 ||
      quote.paymentRequired.accepts[0] !== quote.requirement) throw Error("Supplier payment must contain only its approved terms.");
  const payment = await client.createPaymentPayload(quote.paymentRequired);
  const bytes = payment.payload.transaction;
  if (typeof bytes !== "string") throw Error("Expected a Hedera transfer.");
  const transfer = Transaction.fromBytes(Buffer.from(bytes, "base64"));
  const id = supplierTransactionKey(transfer.transactionId?.toString() ?? "");
  if (!(transfer instanceof TransferTransaction) || !id ||
      transfer.transactionId?.accountId?.toString() !== quote.requirement.extra.feePayer ||
      transfer.nftTransfers.size) throw Error("Signed transfer differs from the approved payment.");

  const tokens = [...transfer.tokenTransfers];
  const hbar = quote.asset === supplierAsset;
  const entries = hbar ? transfer.hbarTransfersList.map(entry => [entry.accountId.toString(), entry.amount.toTinybars().toString()] as const) :
    [...(tokens[0]?.[1] ?? [])].map(([account, amount]) => [account.toString(), amount.toString()] as const);
  const movement = new Map(entries);
  if (hbar ? tokens.length !== 0 || transfer.hbarTransfersList.some(entry => entry.isApproved)
    : transfer.hbarTransfersList.length !== 0 || tokens.length !== 1 || tokens[0][0].toString() !== quote.asset) {
    throw Error("Signed transfer contains unapproved assets or allowances.");
  }
  if (entries.length !== 2 || movement.size !== 2 || movement.get(wallet.account) !== "-" + quote.amount ||
      movement.get(quote.payTo) !== quote.amount) throw Error("Signed amount or recipient differs from the approved payment.");

  let submitted = false;
  return {
    id,
    async submitOnce(orderDeadlineMs: number) {
      if (submitted) throw Error("This supplier transaction has already been submitted.");
      submitted = true;
      const now = Date.now();
      if (now >= quote.deadlineMs) throw Error("Supplier quote expired before purchase.");
      const availableMs = orderDeadlineMs - now;
      if (!Number.isSafeInteger(availableMs) || availableMs <= 0) throw Error("Order deadline expired before purchase.");
      const reply = await fetch(quote.endpoint, {
        ...request, headers: { Accept: "application/json",
          ...(request.method === "POST" && { "Content-Type": "application/json" }),
          ...client.encodePaymentSignatureHeader(payment) },
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(Math.min(availableMs, supplierPurchaseTimeoutMs)),
      });
      const receipt = reply.headers.get("payment-response");
      if (!reply.ok || !receipt || !settlementMatches(decodeX402Header(receipt), id)) {
        await reply.body?.cancel();
        throw Error("Supplier did not return a matching payment receipt.");
      }
      return readResult(reply, maxResultBytes);
    },
  };
}

function settlementMatches(receipt: unknown, transaction: string) {
  const value = receipt as { success?: boolean; network?: string; transaction?: string; transactionId?: string } | null;
  const id = value?.transaction ?? value?.transactionId;
  return value?.success === true && value.network === supplierNetwork && typeof id === "string" &&
    supplierTransactionKey(id) === transaction;
}

async function readResult(response: Response, maxResultBytes: number): Promise<unknown> {
  if (!response.headers.get("content-type")?.includes("application/json") || !response.body) {
    await response.body?.cancel();
    throw Error("Expected a JSON supplier result.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let data = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(data + decoder.decode());
      size += value.byteLength;
      if (size > maxResultBytes) throw Error("Supplier response exceeded the supported size.");
      data += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
