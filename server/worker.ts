import { setTimeout as delay } from "node:timers/promises";
import { PrivateKey } from "@x402/hedera";
import { prepareSupplierPayment, type WorkerWallet } from "./execution/executor";
import { beginSupplierAttempt, claimBuyerReconciliation, claimPaidOrder, reconcileNativePayment, recordReconciledSupplierDebit, saveSupplierResult, holdSupplierAttempt } from "./orders";
import { marketFreshnessWindowMs, marketResult, mirrorContainsSupplierTransfer, supplierNetwork, supplierPayTo, supplierTransactionKey } from "./worker-supplier";
import { readRhizoQuote, rhizoCommitment, rhizoPayTo, rhizoPrompt, rhizoResult } from "./rhizo";

import { vouchBalance } from "./vouch";
import { applyMarketTaskResult } from "./market-task";
import { formatSupplierResult, refreshSupplierQuote, supplierTransferMatches } from "./supplier-routing";
import { supplierMirrorAttempts, supplierMirrorRetryDelayMs, supplierMirrorTimeoutMs } from "./worker-timing";
import { marketBriefPrompt, validateMarketBriefNote } from "./market-brief";
import { supplierTransferFailed } from "./refunds";
import { beginBriefPayment, claimBriefReconciliation, claimBriefStep, parkBriefStep,
  recordBriefSettlement, recoverExpiredBriefs, saveBriefOutput, type BriefReconciliation } from "./subcontracts";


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

function verifiedBriefTransfer(payload: unknown, transaction: string, seller: string, recipient: string, amount: string) {
  const listed = (payload as { transactions?: unknown } | null)?.transactions;
  if (!Array.isArray(listed)) return false;
  const primary = listed.filter(row => row && row.result !== "DUPLICATE_TRANSACTION" && row.scheduled !== true &&
    Number(row.nonce ?? 0) === 0 && typeof row.transaction_id === "string" &&
    supplierTransactionKey(row.transaction_id) === transaction);
  const [record] = primary;
  return primary.length === 1 && !record.token_transfers?.length && !record.nft_transfers?.length &&
    mirrorContainsSupplierTransfer({ transactions: primary }, transaction, seller, recipient, amount);
}

async function confirmSupplierPayment(transaction: string, payer: string,
  quote: Awaited<ReturnType<typeof refreshSupplierQuote | typeof readRhizoQuote>>, brief = false) {
  for (let attempt = 1; attempt <= supplierMirrorAttempts; attempt++) {
    try {
      const response = await fetch(mirrorEndpoint + transaction, {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(supplierMirrorTimeoutMs),
      });
      if (response.ok) {
        const record = await response.json();
        const matched = brief ? verifiedBriefTransfer(record, transaction, payer, quote.payTo, quote.amount) : quote.provider === "rhizo"
          ? mirrorContainsSupplierTransfer(record, transaction, payer, quote.payTo, quote.amount)
          : supplierTransferMatches(record, transaction, payer, quote);
        if (matched) return true;
      }
    } catch {
      // Receipt discovery is observational. Never resend the signed payment here.
    }
    if (attempt < supplierMirrorAttempts) await delay(supplierMirrorRetryDelayMs);
  }
  return false;
}

let preferBrief = true;

export async function reconcileBriefStep(seller: string, saved: BriefReconciliation) {
  const recipient = saved.position === 1 ? supplierPayTo : rhizoPayTo;
  const response = await fetch(mirrorEndpoint + saved.transaction, {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(supplierMirrorTimeoutMs),
  }).catch(() => null);
  const payload: unknown = response?.ok ? await response.json().catch(() => null) : null;
  const paid = verifiedBriefTransfer(payload, saved.transaction, seller, recipient, saved.amount);
  if (!paid && !supplierTransferFailed(payload, saved.transaction, seller, recipient)) return "unresolved";
  await recordBriefSettlement(seller, saved.id, saved.transaction, paid);
  return paid ? "confirmed-debit" : "confirmed-failure";
}

async function runBriefOnce(wallet: WorkerWallet, supportsRhizo: boolean, progress: () => void) {
  await recoverExpiredBriefs(wallet.account);
  progress();
  const saved = await claimBriefReconciliation(wallet.account);
  if (saved) {
    await reconcileBriefStep(wallet.account, saved);
    progress();
    return true;
  }
  if (!supportsRhizo) return false;
  const step = await claimBriefStep(wallet.account);
  progress();
  if (!step) return false;
  try {
    const quote = step.position === 1 ? await refreshSupplierQuote("oracle7", step.pair, step.budget)
      : await readRhizoQuote(marketBriefPrompt(step.pair, step.snapshot ?? ""), BigInt(step.budget));
    const prepared = await prepareSupplierPayment(wallet, quote, quote.provider === "rhizo" ? quote.request : { method: "GET" });
    if (!await beginBriefPayment(step, wallet.account, prepared.id, quote.costTinybars)) {
      await parkBriefStep(step, "The subcontract is no longer eligible under the saved budget and deadline.");
      return true;
    }
    progress();
    let delivery: string | undefined;
    try {
      const received = await prepared.submitOnce();
      delivery = quote.provider === "rhizo" ? validateMarketBriefNote(rhizoResult(received))
        : marketResult(quote.pair, received);
    } catch {
      // A missing usable response says nothing about whether supplier funds moved.
    }
    if (delivery !== undefined) await saveBriefOutput(step, prepared.id, delivery);
    progress();

    const paid = await confirmSupplierPayment(prepared.id, wallet.account, quote, true);
    progress();
    if (paid) {
      await recordBriefSettlement(wallet.account, step.id, prepared.id, true);
    } else {
      await parkBriefStep(step, "Waiting for confirmation of a recorded subcontract payment. TaskRoute will not make another purchase while it is uncertain.");
    }
    return true;
  } catch {
    await parkBriefStep(step, "A subcontract could not be completed. TaskRoute will reconcile any recorded payment before resolving the order.");
    return true;
  }
}

export async function runSupplierWorkerOnce(wallet: WorkerWallet, progress: () => void = () => {}): Promise<boolean> {
  const unchecked = await claimBuyerReconciliation(wallet.account);
  if (unchecked) await reconcileNativePayment(unchecked);
  progress();

  const hasRhizo = process.env.TASKROUTE_RHIZO_TESTNET === "true";
  const briefFirst = preferBrief;
  preferBrief = !preferBrief;
  if (briefFirst && await runBriefOnce(wallet, hasRhizo, progress)) return true;
  const order = await claimPaidOrder(wallet.account, hasRhizo);
  progress();
  if (!order) return !briefFirst && await runBriefOnce(wallet, hasRhizo, progress);
  if (order.supplierTransaction) {
    await holdSupplierAttempt(order.id, "A supplier payment attempt already exists. Reconcile it before any replacement purchase.");
    return true;
  }

  let started = false;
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
    const supplierTransaction = prepared.id;

    // Persist the exact transaction before the only HTTP request allowed to settle it.
    if (!await beginSupplierAttempt(order.id, supplierTransaction, quote.costTinybars,
      quote.provider === 'vouch' ? quote.amount : undefined)) {
      await holdSupplierAttempt(order.id, "Order is no longer eligible for the quoted supplier purchase.");
      return true;
    }
    started = true;
    progress();

    let delivery: string | undefined;
    try {
      const earliestMarketTime = Date.now() - marketFreshnessWindowMs;
      const output = await prepared.submitOnce();
      delivery = quote.provider === "rhizo" ? rhizoResult(output)
        : applyMarketTaskResult(order.marketPlan, formatSupplierResult(quote, output, earliestMarketTime), output);
    } catch {
      // Payment could have completed before the supplier lost the response.
    }

    if (delivery !== undefined) {
      await saveSupplierResult(order.id, supplierTransaction, { kind: "text", content: delivery });
    }
    progress();
    const paid = await confirmSupplierPayment(supplierTransaction, wallet.account, quote);
    progress();
    if (paid) {
      await recordReconciledSupplierDebit(order.id, wallet.account, supplierTransaction);
    } else {
      await holdSupplierAttempt(order.id,
        "Supplier settlement has not been confirmed. Check the recorded transaction before refunding or replacing it.");
    }
    return true;
  } catch {
    await holdSupplierAttempt(order.id, started
      ? "Fulfillment failed after creating a supplier payment attempt. Reconcile the recorded transaction before retrying."
      : "Could not start a compatible supplier purchase within the order budget.");
    return true;
  }
}
