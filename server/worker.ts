import { scoutbookStepInput } from "../lib/composed-work";
import { getScoutbookQuote, scoutbookPayTo, scoutbookResult, scoutbookTransferMatches } from "./scoutbook";
import { setTimeout as delay } from "node:timers/promises";
import { PrivateKey } from "@x402/hedera";
import { buildDependentTextPrompt, buildScoutbookSummaryPrompt, dependentTextCommitment, readTextTransform, validateScoutbookSummary } from "./composed-dependency";
import { mixedLookupsMatch, readMixedLookups } from "../lib/mixed-work";
import { runMixedLookups } from "./mixed-work";
import { prepareSupplierPayment, type WorkerWallet } from "./execution/executor";
import { beginSupplierAttempt, claimBuyerReconciliation, claimConditionalOrder, claimPaidOrder, claimedSupplierOrder, failConditionalOrder, recordConditionalDecision, reconcileNativePayment, recordReconciledSupplierDebit, saveSupplierResult, holdSupplierAttempt, type Delivery } from "./orders";
import { marketFreshnessWindowMs, marketResult, mirrorContainsSupplierTransfer, supplierNetwork, supplierPayTo, supplierTransactionKey } from "./worker-supplier";
import { readRhizoQuote, rhizoCommitment, rhizoPayTo, rhizoPrompt, rhizoResult } from "./rhizo";

import { vouchBalance } from "./vouch";
import { readKrakenTrade } from "./kraken";
import { applyMarketTaskResult, conditionalOracleResult } from "./market-task";
import { formatSupplierResult, refreshSupplierQuote, supplierTransferMatches } from "./supplier-routing";
import { supplierMirrorAttempts, supplierMirrorRetryDelayMs, supplierMirrorTimeoutMs } from "./worker-timing";
import { marketBriefPrompt, validateMarketBriefNote } from "./market-brief";
import { supplierTransferFailed } from "./refunds";
import { beginBriefPayment, claimBriefReconciliation, claimBriefStep, parkBriefStep,
  recordBriefSettlement, recoverExpiredBriefs, saveBriefOutput, type BriefReconciliation, type BriefStep } from "./subcontracts";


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
  quote: Awaited<ReturnType<typeof refreshSupplierQuote | typeof readRhizoQuote | typeof getScoutbookQuote>>, brief = false) {
  for (let attempt = 1; attempt <= supplierMirrorAttempts; attempt++) {
    try {
      const response = await fetch(mirrorEndpoint + transaction, {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(supplierMirrorTimeoutMs),
      });
      if (response.ok) {
        const record = await response.json();
        const matched = quote.provider === "scoutbook" ? scoutbookTransferMatches(record, transaction, payer, quote.amount)
          : brief ? verifiedBriefTransfer(record, transaction, payer, quote.payTo, quote.amount)
          : quote.provider === "rhizo" ? mirrorContainsSupplierTransfer(record, transaction, payer, quote.payTo, quote.amount)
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

let nextQueue = 0;

export async function reconcileBriefStep(seller: string, saved: BriefReconciliation) {
  const recipient = saved.provider === "oracle7" ? supplierPayTo : saved.provider === "scoutbook" ? scoutbookPayTo : rhizoPayTo;
  const response = await fetch(mirrorEndpoint + saved.transaction, {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(supplierMirrorTimeoutMs),
  }).catch(() => null);
  const payload: unknown = response?.ok ? await response.json().catch(() => null) : null;
  const paid = saved.provider === "scoutbook" ? scoutbookTransferMatches(payload, saved.transaction, seller, saved.amount)
    : verifiedBriefTransfer(payload, saved.transaction, seller, recipient, saved.amount);
  if (!paid && !supplierTransferFailed(payload, saved.transaction, seller, recipient)) return "unresolved";
  await recordBriefSettlement(seller, saved.id, saved.transaction, paid);
  return paid ? "confirmed-debit" : "confirmed-failure";
}

async function quoteBriefStep(step: BriefStep) {
  if (step.kind === "market_brief") return step.position === 1
    ? refreshSupplierQuote("oracle7", step.pair, step.budget)
    : readRhizoQuote(marketBriefPrompt(step.pair, step.snapshot ?? ""), BigInt(step.budget));
  if (!step.input || !step.label) throw Error("The saved composed step is incomplete.");
  if (step.dependent_template !== null) {
    const followup = readTextTransform(step.dependent_template);
    const canSupplyInput = step.kind === "composed_scoutbook"
      ? step.position === 1 && step.provider === "scoutbook" && followup?.kind === "summarize"
      : step.provider === "rhizo";
    if (!followup || !canSupplyInput || step.dependent_request_hash !== dependentTextCommitment(step.dependent_template)) {
      throw Error("The saved dependent step does not match its text transform commitment.");
    }
  }
  if (step.input_source !== null) {
    if (step.input_source !== "prior_text" || step.position !== 2 || step.provider !== "rhizo" || step.prior_text === null ||
        step.request_hash !== dependentTextCommitment(step.input)) {
      throw Error("The saved text transform lacks its committed template or a confirmed prior result.");
    }
    const prompt = step.kind === "composed_scoutbook" ? buildScoutbookSummaryPrompt(step.input, step.prior_text)
      : buildDependentTextPrompt(step.input, step.prior_text);
    return readRhizoQuote(prompt, BigInt(step.budget));
  }
  if (step.provider === "scoutbook") {
    const dependent = step.kind === "composed_scoutbook" && step.position === 1 && !!step.dependent_template;
    const independent = step.kind === "composed_independent_scoutbook" && step.dependent_template === null;
    if ((!dependent && !independent) || step.input !== scoutbookStepInput ||
        step.input_source !== null || step.request_hash !== null) throw Error("The saved opportunities step is invalid.");
    return getScoutbookQuote(step.budget);
  }
  if (step.provider === "oracle7" && step.request_hash === null) {
    return refreshSupplierQuote("oracle7", step.input, step.budget);
  }
  if (step.provider === "rhizo" && step.request_hash === rhizoCommitment(step.input)) {
    return readRhizoQuote(step.input, BigInt(step.budget));
  }
  throw Error("The saved composed step does not match its supplier and input commitment.");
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
  const step = await claimBriefStep(wallet.account, supportsRhizo);
  progress();
  if (!step) return false;
  try {
    const quote = await quoteBriefStep(step);
    if (quote.provider !== step.provider) throw Error("The supplier quote does not match the saved step.");
    const prepared = await prepareSupplierPayment(wallet, quote, quote.provider === "rhizo" ? quote.request : { method: "GET" },
      quote.provider === "scoutbook" || quote.provider === "rhizo" ? 96 * 1024 : undefined);
    if (!await beginBriefPayment(step, wallet.account, prepared.id, quote.costTinybars)) {
      await parkBriefStep(step, "The subcontract is no longer eligible under the saved budget and deadline.");
      return true;
    }
    progress();
    let delivery: string | undefined;
    try {
      const received = await prepared.submitOnce(step.deadline_at.getTime());
      if (quote.provider === "rhizo") {
        const text = rhizoResult(received);
        if (step.dependent_template !== null) buildDependentTextPrompt(step.dependent_template, text);
        if (step.kind === "composed_scoutbook") {
          if (!step.input) throw Error("The saved opportunities summary instruction is missing.");
          delivery = validateScoutbookSummary(text, step.input);
        } else {
          delivery = step.kind === "market_brief" ? validateMarketBriefNote(text) : text;
        }
      } else if (quote.provider === "scoutbook") {
        const shortlist = scoutbookResult(received);
        if (step.kind === "composed_scoutbook") {
          if (!step.dependent_template) throw Error("The saved opportunities summary instruction is missing.");
          buildScoutbookSummaryPrompt(step.dependent_template, shortlist);
        }
        delivery = shortlist;
      } else {
        delivery = marketResult(quote.pair, received);
      }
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
  const firstQueue = nextQueue;
  nextQueue = (nextQueue + 1) % 3;
  let conditional: Awaited<ReturnType<typeof claimConditionalOrder>> = null;
  let order: Awaited<ReturnType<typeof claimPaidOrder>> = null;
  for (let offset = 0; offset < 3 && !order; offset++) {
    switch ((firstQueue + offset) % 3) {
      case 0:
        if (await runBriefOnce(wallet, hasRhizo, progress)) return true;
        break;
      case 1:
        conditional = await claimConditionalOrder(wallet.account);
        if (conditional) order = claimedSupplierOrder(conditional.order);
        break;
      case 2:
        order = await claimPaidOrder(wallet.account, hasRhizo);
        break;
    }
    progress();
  }
  if (!order) return false;
  if (order.supplierTransaction) {
    await holdSupplierAttempt(order.id, "A supplier payment attempt already exists. Reconcile it before any replacement purchase.", order.mixed?.claim);
    return true;
  }

  let started = false;
  let purchaseDecision: NonNullable<Awaited<ReturnType<typeof recordConditionalDecision>>> | undefined;
  try {
    const policy = conditional?.order.market_plan?.conditionalVerification;
    if (conditional) {
      if (!policy || conditional.order.deadline_at <= new Date()) {
        await failConditionalOrder(order.id, conditional.claim, "The conditional check could not start before its deadline.");
        return true;
      }
      const decision = conditional.order.conditional_decision ??
        await recordConditionalDecision(conditional.order, conditional.claim, await readKrakenTrade());
      progress();
      if (!decision) {
        await failConditionalOrder(order.id, conditional.claim, "The conditional decision could not be saved within the order deadline.");
        return true;
      }
      if (decision.branch === "skip") return true;
      purchaseDecision = decision;
    }
    let lookupResults;
    if (order.mixed) {
      try {
        const lookups = readMixedLookups(order.mixed.lookups);
        if (!lookups || !order.mixed.claim) throw Error("The saved lookup plan is incomplete.");
        lookupResults = await runMixedLookups(lookups);
        if (!mixedLookupsMatch(lookups, lookupResults)) throw Error("The lookup results do not match the saved plan.");
      } catch {
        await holdSupplierAttempt(order.id, "A required read-only lookup could not be completed. The order will be reviewed for a refund.", order.mixed.claim);
        return true;
      }
      progress();
    }
    const prompt = order.supplierProvider === "rhizo" ? rhizoPrompt(order.task) : null;
    const quote = order.supplierProvider === "rhizo"
      ? await (async () => {
        if (process.env.TASKROUTE_RHIZO_TESTNET !== "true" || !prompt || order.requestHash !== rhizoCommitment(prompt)) {
          throw Error("The saved Rhizo request is disabled or does not match its commitment.");
        }
        return readRhizoQuote(prompt, BigInt(order.supplierBudget));
      })()
      : order.supplierProvider === "scoutbook" ? await getScoutbookQuote(order.supplierBudget)
      : await refreshSupplierQuote(order.supplierProvider, order.supplierChoice, order.supplierBudget,
        order.supplierOfferAtomic ?? undefined);
    if (quote.provider === "vouch" && await vouchBalance(wallet.account) < BigInt(quote.amount)) {
      throw Error("Seller has insufficient test USDC for Vouch");
    }
    const prepared = await prepareSupplierPayment(wallet, quote, quote.provider === "rhizo" ? quote.request : { method: "GET" },
      quote.provider === "scoutbook" || quote.provider === "rhizo" ? 96 * 1024 : undefined);
    const supplierTransaction = prepared.id;

    // Persist the exact transaction before the only HTTP request allowed to settle it.
    if (!await beginSupplierAttempt(order.id, supplierTransaction, quote.costTinybars,
      quote.provider === "vouch" ? quote.amount : undefined, conditional?.claim ?? order.mixed?.claim, lookupResults)) {
      const message = "Order is no longer eligible for the quoted supplier purchase.";
      if (conditional) await failConditionalOrder(order.id, conditional.claim, message);
      else await holdSupplierAttempt(order.id, message, order.mixed?.claim);
      return true;
    }
    started = true;
    progress();

    let delivery: Delivery | undefined;
    try {
      const earliestMarketTime = Date.now() - marketFreshnessWindowMs;
      const output = await prepared.submitOnce(order.deadlineAt.getTime());
      if (quote.provider === "scoutbook") {
        const content = scoutbookResult(output);
        delivery = { kind: "text", content, ...(order.mixed && { scoutbookSourceText: content }) };
      } else {
        delivery = policy && purchaseDecision
          ? conditionalOracleResult(policy, output, purchaseDecision)
          : { kind: "text", content: quote.provider === "rhizo" ? rhizoResult(output)
            : applyMarketTaskResult(order.marketPlan, formatSupplierResult(quote, output, earliestMarketTime), output) };
      }
    } catch (error) {
      // Payment could have completed before the supplier lost the response.
      console.error("Supplier result rejected for order " + order.id + ": " + (error instanceof Error ? error.message : "unknown error"));
    }

    if (delivery !== undefined) {
      await saveSupplierResult(order.id, supplierTransaction, delivery);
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
    if (conditional && !started) {
      await failConditionalOrder(order.id, conditional.claim, "A required source was unavailable within the saved price and deadline. The order will be reviewed for a refund.");
      return true;
    }
    await holdSupplierAttempt(order.id, started
      ? "Fulfillment failed after creating a supplier payment attempt. Reconcile the recorded transaction before retrying."
      : "Could not start a compatible supplier purchase within the order budget.", order.mixed?.claim);
    return true;
  }
}
