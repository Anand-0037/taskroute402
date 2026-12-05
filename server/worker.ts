import { setTimeout as delay } from "node:timers/promises";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { createClientHederaSigner, PrivateKey, Transaction, TransferTransaction } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { beginSupplierAttempt, claimBuyerReconciliation, claimPaidOrder, confirmPayment, finishSupplierAttempt, holdSupplierAttempt } from "./orders";
import { mirrorPayment } from "./hedera-payments";
import { decodeX402Header, getSupplierQuote, marketResult, mirrorContainsSupplierTransfer, supplierAsset, supplierNetwork, supplierTransactionKey } from "./worker-supplier";

const mirrorEndpoint = "https://testnet.mirrornode.hedera.com/api/v1/transactions/";
const hbarAccount = /^0\.0\.[1-9]\d*$/;

type WorkerWallet = { account: string; key: PrivateKey };

export function workerWallet(): WorkerWallet {
  const account = process.env.HEDERA_SELLER_ACCOUNT_ID?.trim();
  const key = process.env.HEDERA_SELLER_PRIVATE_KEY?.trim();
  if (!account || !hbarAccount.test(account) || !key) {
    throw new Error("Configure a funded Hedera testnet seller account and private key before starting the worker");
  }
  if (process.env.HEDERA_NETWORK && process.env.HEDERA_NETWORK !== supplierNetwork) {
    throw new Error("The worker only supports Hedera testnet");
  }
  try {
    return { account, key: PrivateKey.fromString(key) };
  } catch {
    throw new Error("The configured Hedera testnet seller key has an unsupported encoding");
  }
}

function settlementMatches(receipt: unknown, transaction: string): boolean {
  if (typeof receipt !== "object" || receipt === null) return false;
  const payment = receipt as Record<string, unknown>;
  const id = payment.transaction ?? payment.transactionId;
  return payment.success === true && payment.network === supplierNetwork &&
    typeof id === "string" && supplierTransactionKey(id) === supplierTransactionKey(transaction);
}

async function confirmSupplierPayment(transaction: string, payer: string, payTo: string, amount: string) {
  for (let attempt = 0; attempt < 7; attempt++) {
    try {
      const response = await fetch(mirrorEndpoint + transaction, {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(4000),
      });
      if (response.ok && mirrorContainsSupplierTransfer(await response.json(), transaction, payer, payTo, amount)) {
        return true;
      }
    } catch {
      // Receipt discovery is observational. Never resend the signed payment here.
    }
    if (attempt < 6) await delay(1200);
  }
  return false;
}

async function readSnapshot(response: Response): Promise<unknown> {
  if (!response.headers.get("content-type")?.includes("application/json") || !response.body) {
    throw new Error("Supplier returned the wrong result format");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let data = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) throw new Error("Supplier response exceeded the supported size");
      data += decoder.decode(value, { stream: true });
    }
    return JSON.parse(data + decoder.decode());
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function runSupplierWorkerOnce(wallet: WorkerWallet): Promise<boolean> {
  const unchecked = await claimBuyerReconciliation(wallet.account);
  if (unchecked?.payment_tx && await mirrorPayment(unchecked)) {
    await confirmPayment(unchecked.id, unchecked.payment_tx);
  }

  const order = await claimPaidOrder(wallet.account);
  if (!order) return false;
  if (order.supplierTransaction) {
    await holdSupplierAttempt(order.id, "A supplier payment attempt already exists. Reconcile it before any replacement purchase.");
    return true;
  }

  let supplierTransaction: string | null = null;
  let started = false;
  let paid = false;
  try {
    const quote = await getSupplierQuote(order.supplierChoice, order.supplierBudget);
    if (quote.payTo === wallet.account || quote.requirement.extra.feePayer === wallet.account) {
      throw new Error("Seller account must be separate from the supplier and facilitator");
    }
    const signer = createClientHederaSigner(wallet.account, wallet.key, { network: supplierNetwork });
    const coreClient = new x402Client()
      .register(supplierNetwork, new ExactHederaScheme(signer))
      .setSpendControls({ allowedAssets: [{ network: supplierNetwork, asset: supplierAsset, maxAmountPerPayment: quote.amount }] });
    const client = new x402HTTPClient(coreClient);
    const payment = await client.createPaymentPayload(quote.paymentRequired);
    if (typeof payment.payload.transaction !== "string") throw new Error("Expected a native Hedera transfer");
    const transfer = Transaction.fromBytes(Buffer.from(payment.payload.transaction, "base64"));
    supplierTransaction = supplierTransactionKey(transfer.transactionId?.toString() ?? "");
    if (!(transfer instanceof TransferTransaction) || !supplierTransaction) {
      throw new Error("Could not identify the signed native transfer");
    }
    if (Date.now() >= quote.deadlineMs) throw new Error("Supplier quote expired before purchase");

    // Persist the exact transaction before the only HTTP request allowed to settle it.
    if (!await beginSupplierAttempt(order.id, supplierTransaction, quote.amount)) {
      await holdSupplierAttempt(order.id, "Order is no longer eligible for the quoted supplier purchase.");
      return true;
    }
    started = true;

    let delivery: string | undefined;
    try {
      const reply = await fetch(quote.endpoint, {
        headers: { Accept: "application/json", ...client.encodePaymentSignatureHeader(payment) },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(18000),
      });
      const receipt = reply.headers.get("payment-response");
      if (!reply.ok || !receipt || !settlementMatches(decodeX402Header(receipt), supplierTransaction)) {
        await reply.body?.cancel();
      } else {
        delivery = marketResult(quote.pair, await readSnapshot(reply));
      }
    } catch {
      // Payment could have completed before the supplier lost the response.
    }

    paid = await confirmSupplierPayment(supplierTransaction, wallet.account, quote.payTo, quote.amount);
    if (!paid || delivery === undefined) {
      await holdSupplierAttempt(order.id, paid
        ? "Supplier debit confirmed. A usable delivery or matching payment receipt was not received."
        : "Supplier settlement has not been confirmed. Check the recorded transaction before refunding or replacing it.", paid);
      return true;
    }

    await finishSupplierAttempt(order.id, { kind: "text", content: delivery }, supplierTransaction);
    return true;
  } catch {
    await holdSupplierAttempt(order.id, started
      ? "Fulfillment failed after creating a supplier payment attempt. Reconcile the recorded transaction before retrying."
      : "Could not start a compatible supplier purchase within the order budget.", paid);
    return true;
  }
}
