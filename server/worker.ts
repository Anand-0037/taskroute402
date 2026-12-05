import { setTimeout as delay } from "node:timers/promises";
import { PrivateKey } from "@x402/hedera";
import { prepareSupplierPayment, type WorkerWallet } from "./execution/executor";
import { beginSupplierAttempt, claimBuyerReconciliation, claimPaidOrder, reconcileNativePayment, finishSupplierAttempt, holdSupplierAttempt } from "./orders";
import { mirrorContainsSupplierTransfer, supplierNetwork } from "./worker-supplier";
import { readRhizoQuote, rhizoCommitment, rhizoPrompt, rhizoResult } from "./rhizo";

import { vouchBalance } from "./vouch";
import { applyMarketTaskResult } from "./market-task";
import { formatSupplierResult, refreshSupplierQuote, supplierTransferMatches } from "./supplier-routing";

const mirrorEndpoint = "https://testnet.mirrornode.hedera.com/api/v1/transactions/";
const hbarAccount = /^0\.0\.[1-9]\d*$/;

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

async function confirmSupplierPayment(transaction: string, payer: string, quote: Awaited<ReturnType<typeof refreshSupplierQuote | typeof readRhizoQuote>>) {
  for (let attempt = 0; attempt < 7; attempt++) {
    try {
      const response = await fetch(mirrorEndpoint + transaction, {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(4000),
      });
      if (response.ok) {
        const record = await response.json();
        const matched = quote.provider === "rhizo"
          ? mirrorContainsSupplierTransfer(record, transaction, payer, quote.payTo, quote.amount)
          : supplierTransferMatches(record, transaction, payer, quote);
        if (matched) return true;
      }
    } catch {
      // Receipt discovery is observational. Never resend the signed payment here.
    }
    if (attempt < 6) await delay(1200);
  }
  return false;
}

export async function runSupplierWorkerOnce(wallet: WorkerWallet): Promise<boolean> {
  const unchecked = await claimBuyerReconciliation(wallet.account);
  if (unchecked) await reconcileNativePayment(unchecked);

  const order = await claimPaidOrder(wallet.account, process.env.TASKROUTE_RHIZO_TESTNET === "true");
  if (!order) return false;
  if (order.supplierTransaction) {
    await holdSupplierAttempt(order.id, "A supplier payment attempt already exists. Reconcile it before any replacement purchase.");
    return true;
  }

  let supplierTransaction: string | null = null;
  let started = false;
  let paid = false;
  try {
    const prompt = order.supplierProvider === "rhizo" ? rhizoPrompt(order.task) : null;
    const quote = order.supplierProvider === "rhizo"
      ? await (async () => {
        if (process.env.TASKROUTE_RHIZO_TESTNET !== "true" || !prompt || order.requestHash !== rhizoCommitment(prompt)) {
          throw Error("The saved Rhizo request is disabled or does not match its commitment.");
        }
        return readRhizoQuote(prompt, BigInt(order.supplierBudget));
      })()
      : await refreshSupplierQuote(order.supplierProvider, order.supplierChoice, order.supplierBudget,
        order.supplierOfferAtomic ?? undefined);
    if (quote.provider === "vouch" && await vouchBalance(wallet.account) < BigInt(quote.amount)) {
      throw Error("Seller has insufficient test USDC for Vouch");
    }
    const prepared = await prepareSupplierPayment(wallet, quote, quote.provider === "rhizo" ? quote.request : { method: "GET" });
    supplierTransaction = prepared.id;

    // Persist the exact transaction before the only HTTP request allowed to settle it.
    if (!await beginSupplierAttempt(order.id, supplierTransaction, quote.costTinybars,
      quote.provider === 'vouch' ? quote.amount : undefined)) {
      await holdSupplierAttempt(order.id, "Order is no longer eligible for the quoted supplier purchase.");
      return true;
    }
    started = true;

    let delivery: string | undefined;
    try {
      const earliestAggregation = Date.now() - 120_000;
      const output = await prepared.submitOnce();
      delivery = quote.provider === "rhizo" ? rhizoResult(output)
        : applyMarketTaskResult(order.marketPlan, formatSupplierResult(quote, output, earliestAggregation), output);
    } catch {
      // Payment could have completed before the supplier lost the response.
    }

    paid = await confirmSupplierPayment(supplierTransaction, wallet.account, quote);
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
