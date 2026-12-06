import { scoutbookPayTo, scoutbookTransferMatches } from "./scoutbook";
import { maximumRefundFee } from "./treasury";
import { refundRequestTimeoutMs, refundMirrorTimeoutMs, refundRetryBackoffMs } from "./worker-timing";
import { storeFailedRefund, type FailedRefundEvidence } from "./refund-failures";
import { Client, Hbar, TransactionId, TransferTransaction, type PrivateKey } from "@x402/hedera";
import {
  beginRefundAttempt,
  claimRefundOrder,
  claimRefundRecovery,
  claimSupplierReconciliationForRefund,
  finishRefundAttempt,
  findOrder,
  flagExhaustedSupplierProbes,
  holdRefundAttempt,
  recordReconciledSupplierDebit,
  recordReconciledSupplierFailure,
  type UnreconciledSupplier,
} from "./orders";
import { mirrorAccountNet, mirrorTransferAmount, mirrorContainsSupplierTransfer, supplierTransactionKey } from "./worker-supplier";

import { vouchTransferMatches } from "./vouch";
import { rhizoPayTo } from "./rhizo";

const mirrorTransactions = "https://testnet.mirrornode.hedera.com/api/v1/transactions";
const mirrorEndpoint = mirrorTransactions + "/";
const oracleRecipient = "0.0.11716440";
const refundTransactionDuration = 120;
const mirrorGraceMs = 60_000;
const accountPattern = /^0\.0\.[1-9]\d*$/;

type Wallet = { account: string; key: PrivateKey };
type RefundOrder = NonNullable<Awaited<ReturnType<typeof claimRefundOrder>>>;
type RefundReceipt =
  | { status: "confirmed"; fee: string }
  | ({ status: "failed" } & FailedRefundEvidence)
  | { status: "unseen" | "mismatch" };

const replaceableRefundFailures = new Set(["INSUFFICIENT_ACCOUNT_BALANCE", "INSUFFICIENT_PAYER_BALANCE", "TRANSACTION_EXPIRED"]);

export function refundReceipt(
  payload: unknown,
  transaction: string,
  seller: string,
  buyer: string,
  amount: string,
): RefundReceipt {
  const expected = mirrorTransferAmount(amount);
  if (!transaction.startsWith(seller + "-") || seller === buyer || expected === null || expected <= 0n) {
    return { status: "mismatch" };
  }
  if (typeof payload !== "object" || payload === null) return { status: "unseen" };
  const rows = (payload as { transactions?: unknown }).transactions;
  if (!Array.isArray(rows)) return { status: "unseen" };

  const matching = rows.filter((value): value is Record<string, unknown> => {
    if (!value || typeof value !== "object") return false;
    const row = value as Record<string, unknown>;
    return row.scheduled !== true && (row.nonce === undefined || row.nonce === 0) &&
      typeof row.transaction_id === "string" && supplierTransactionKey(row.transaction_id) === transaction;
  });
  const primary = matching.filter(row => row.result !== "DUPLICATE_TRANSACTION");
  if (!primary.length) return { status: "unseen" };
  if (primary.length !== 1) return { status: "mismatch" };
  const [row] = primary;
  const fee = mirrorTransferAmount(row.charged_tx_fee);
  if (row.name !== "CRYPTOTRANSFER" || fee === null || fee < 0n || !Array.isArray(row.transfers)) {
    return { status: "mismatch" };
  }
  const sellerNet = mirrorAccountNet(row.transfers, seller);
  const buyerNet = mirrorAccountNet(row.transfers, buyer);
  if (row.result === "SUCCESS" && sellerNet === -expected - fee && buyerNet === expected) {
    return { status: "confirmed", fee: fee.toString() };
  }
  if (matching.length !== 1 || row.scheduled !== false || row.nonce !== 0 ||
      typeof row.result !== "string" || !replaceableRefundFailures.has(row.result) ||
      typeof row.consensus_timestamp !== "string" || !/^\d{9,12}\.\d{9}$/.test(row.consensus_timestamp) ||
      !Array.isArray(row.token_transfers) || row.token_transfers.length !== 0 ||
      !Array.isArray(row.nft_transfers) || row.nft_transfers.length !== 0 ||
      sellerNet !== -fee || buyerNet !== 0n) return { status: "mismatch" };
  return { status: "failed", fee: fee.toString(), consensusTimestamp: row.consensus_timestamp, failureCode: row.result };
}

export function supplierTransferFailed(payload: unknown, transaction: string, seller: string, recipient: string): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const rows = (payload as { transactions?: unknown }).transactions;
  if (!Array.isArray(rows)) return false;
  const primary = rows.filter((value): value is Record<string, unknown> => {
    if (typeof value !== "object" || value === null) return false;
    const row = value as Record<string, unknown>;
    return row.scheduled !== true && (row.nonce === undefined || row.nonce === 0) && row.result !== "DUPLICATE_TRANSACTION" &&
      typeof row.transaction_id === "string" && supplierTransactionKey(row.transaction_id) === transaction;
  });
  const [record] = primary;
  return primary.length === 1 && record.scheduled === false && record.nonce === 0 &&
    record.name === "CRYPTOTRANSFER" &&
    record.result === "INSUFFICIENT_ACCOUNT_BALANCE" && Array.isArray(record.transfers) &&
    mirrorAccountNet(record.transfers, seller) === 0n && mirrorAccountNet(record.transfers, recipient) === 0n;
}

async function readTestnetRecord(transaction: string): Promise<unknown> {
  const key = supplierTransactionKey(transaction);
  if (!key) return null;
  try {
    const response = await fetch(mirrorEndpoint + key, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(refundMirrorTimeoutMs),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

const maximumValidDurationSeconds = 180;
const supplierAbsenceGraceMs = 5 * 60_000; // Inside the worker's 12 one-minute probes, so it resolves automatically.

export function supplierWindowClosed(transaction: string, now = Date.now()) {
  const start = Number(supplierTransactionKey(transaction)?.split("-")[1]);
  return Number.isSafeInteger(start) && start > 0 && now >= (start + maximumValidDurationSeconds) * 1000 + supplierAbsenceGraceMs;
}

export async function supplierRecordAbsent(transaction: string, seller: string) {
  const key = supplierTransactionKey(transaction);
  const start = Number(key?.split("-")[1]);
  if (!key || !accountPattern.test(seller) || !Number.isSafeInteger(start) || start <= 0) return false;
  try {
    const response = await fetch(mirrorEndpoint + key, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(refundMirrorTimeoutMs) });
    await response.body?.cancel();
    if (response.status !== 404) return false;

    // A 404 only describes what this mirror has indexed. Require its consensus watermark to pass
    // the latest time the signed transaction could have settled before treating absence as failure.
    const headResponse = await fetch(mirrorTransactions + "?limit=1&order=desc", {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(refundMirrorTimeoutMs),
    });
    if (!headResponse.ok) return false;
    const head = await headResponse.json() as { transactions?: Array<{ consensus_timestamp?: unknown }> };
    const timestamp = head.transactions?.[0]?.consensus_timestamp;
    if (typeof timestamp !== "string" || !/^\d{9,12}\.\d{9}$/.test(timestamp) ||
        Number(timestamp.split(".")[0]) <= start + maximumValidDurationSeconds + 30) return false;

    const historyUrl = mirrorTransactions + "?account.id=" + seller + "&timestamp=gte:" + (start - 10) + "&limit=100";
    const historyResponse = await fetch(historyUrl, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(refundMirrorTimeoutMs),
    });
    if (!historyResponse.ok) return false;
    const history = await historyResponse.json() as { transactions?: Array<{ transaction_id?: unknown }>; links?: { next?: unknown } };
    return Array.isArray(history.transactions) && !history.links?.next &&
      !history.transactions.some(row => typeof row.transaction_id === "string" &&
        supplierTransactionKey(row.transaction_id) === key);
  } catch {
    return false;
  }
}

function observationExpired(transaction: string) {
  const pieces = transaction.split("-");
  const start = Number(pieces[1]);
  return Number.isSafeInteger(start) &&
    Date.now() >= (start + refundTransactionDuration) * 1000 + mirrorGraceMs;
}

async function reconcileRefund(order: RefundOrder, seller: string, transaction: string) {
  const record = await readTestnetRecord(transaction);
  const receipt = refundReceipt(record, transaction, seller, order.buyer_account, order.amount);
  if (receipt.status === "confirmed") {
    await finishRefundAttempt(order.id, seller, transaction, receipt.fee);
  } else if (receipt.status === "failed") {
    await storeFailedRefund(order.id, seller, transaction, receipt);
  } else if (receipt.status !== "unseen" || observationExpired(transaction)) {
    await holdRefundAttempt(order.id, seller, transaction,
      "The exact testnet refund is not confirmed. The original transaction ID is retained for reconciliation.");
  }
}

type Replacement = { transaction: string; failure: FailedRefundEvidence };

async function inspectRefund(orderId: string, seller: string) {
  const order = await findOrder(orderId);
  if (!order?.refund_tx || !order.buyer_account || order.pay_to !== seller || !order.settlement_verified ||
      order.refund_amount !== "0" || !["needs_review", "refund_pending"].includes(order.status)) {
    throw Error("No unresolved refund was found for this seller and order.");
  }
  const candidate = { id: order.id, buyer_account: order.buyer_account, amount: order.amount, refund_tx: order.refund_tx };
  const receipt = refundReceipt(await readTestnetRecord(order.refund_tx), order.refund_tx, seller, order.buyer_account, order.amount);
  return { candidate, receipt };
}

export async function inspectRefundEvidence(orderId: string, seller: string) {
  const { candidate, receipt } = await inspectRefund(orderId, seller);
  return { orderId, transaction: candidate.refund_tx, observation: receipt };
}

export async function replaceFailedRefund(orderId: string, wallet: Wallet) {
  const { candidate, receipt } = await inspectRefund(orderId, wallet.account);
  if (receipt.status !== "failed") throw Error("Replacement requires an exact indexed failure with no principal transfer.");
  const transaction = await signAndSendRefund(candidate, wallet, { transaction: candidate.refund_tx, failure: receipt });
  if (!transaction) throw Error("No replacement was recorded. Check the prior failure, existing replacement and fee cap.");
  return { orderId, transaction };
}

async function signAndSendRefund(order: RefundOrder, wallet: Wallet, replacement?: Replacement, progress = () => {}) {
  const buyer = order.buyer_account;
  const amount = mirrorTransferAmount(order.amount);
  if (!accountPattern.test(buyer) || buyer === wallet.account || amount === null || amount <= 0n) {
    if (!replacement) await holdRefundAttempt(order.id, wallet.account, null, "The refund recipient or amount is invalid.");
    return null;
  }

  const client = Client.forTestnet().setRequestTimeout(refundRequestTimeoutMs).setGrpcDeadline(refundRequestTimeoutMs - refundRetryBackoffMs)
    .setMinBackoff(refundRetryBackoffMs).setMaxBackoff(refundRetryBackoffMs).setMaxAttempts(1).setMirrorNetwork([]);
  let transaction: string | null = null;
  try {
    const transactionId = TransactionId.generate(wallet.account);
    const id = supplierTransactionKey(transactionId.toString());
    if (!id) throw new Error("Could not read the refund transaction ID");
    let feeCap = maximumRefundFee;
    if (replacement) {
      const approval = await storeFailedRefund(order.id, wallet.account, replacement.transaction, replacement.failure, id);
      if (!approval) return null;
      feeCap = approval.availableFee;
      transaction = id;
    }

    const refund = new TransferTransaction()
      .setTransactionId(transactionId)
      .setTransactionValidDuration(refundTransactionDuration)
      .setRegenerateTransactionId(false)
      .setMaxTransactionFee(Hbar.fromTinybars(feeCap.toString()))
      .addHbarTransfer(wallet.account, Hbar.fromTinybars((-amount).toString()))
      .addHbarTransfer(buyer, Hbar.fromTinybars(amount.toString()))
      .freezeWith(client);
    const signed = await refund.sign(wallet.key);
    if (supplierTransactionKey(signed.transactionId?.toString() ?? "") !== id) {
      throw Error("The signed refund transaction ID changed.");
    }
    if (!replacement) {
      if (!await beginRefundAttempt(order.id, wallet.account, buyer, amount.toString(), id)) return null;
      transaction = id;
    }

    progress();
    // Broadcast at most once. Mirror evidence, rather than the SDK submission result, confirms settlement.
    await signed.execute(client);
  } catch {
    if (!transaction && !replacement) {
      await holdRefundAttempt(order.id, wallet.account, null, "Could not prepare the testnet refund before submission.");
    }
  } finally {
    client.close();
  }

  if (transaction) await reconcileRefund(order, wallet.account, transaction);
  return transaction;
}

const refundLanes: ((wallet: Wallet, progress: () => void) => Promise<boolean>)[] = [
  async (wallet: Wallet) => {
    const order = await claimRefundRecovery(wallet.account);
    if (!order?.refund_tx) return false;
    await reconcileRefund(order, wallet.account, order.refund_tx);
    return true;
  },
  async (wallet, progress) => {
    const order = await claimRefundOrder(wallet.account);
    if (!order) return false;
    await signAndSendRefund(order, wallet, undefined, progress);
    return true;
  },
  async (wallet: Wallet) => {
    await flagExhaustedSupplierProbes(wallet.account);
    const order = await claimSupplierReconciliationForRefund(wallet.account);
    if (!order) return false;
    await reconcileSupplierReview(wallet.account, order);
    return true;
  },
];
let nextRefundLane = 0;

export async function runRefundWorkerOnce(wallet: Wallet, progress = () => {}): Promise<boolean> {
  for (let checked = 0; checked < refundLanes.length; checked++) {
    const process = refundLanes[nextRefundLane];
    nextRefundLane = (nextRefundLane + 1) % refundLanes.length;
    if (await process(wallet, progress)) return true;
    progress();
  }
  return false;
}

export async function reconcileSupplierReview(seller: string, unresolved: UnreconciledSupplier) {
  const record = await readTestnetRecord(unresolved.supplier_tx);
  const isVouch = unresolved.supplier_provider === "vouch";
  const recipient = unresolved.supplier_provider === "rhizo" ? rhizoPayTo
    : unresolved.supplier_provider === "scoutbook" ? scoutbookPayTo : oracleRecipient;
  const matched = isVouch ? !!unresolved.supplier_spend_atomic &&
    vouchTransferMatches(record, unresolved.supplier_tx, seller, unresolved.supplier_spend_atomic) :
    unresolved.supplier_provider === "scoutbook" ? scoutbookTransferMatches(record, unresolved.supplier_tx, seller, unresolved.supplier_intent)
      : mirrorContainsSupplierTransfer(record, unresolved.supplier_tx, seller, recipient, unresolved.supplier_intent);
  if (matched) {
    await recordReconciledSupplierDebit(unresolved.id, seller, unresolved.supplier_tx);
    return "confirmed-debit";
  }
  if (!isVouch && supplierTransferFailed(record, unresolved.supplier_tx, seller, recipient)) {
    await recordReconciledSupplierFailure(unresolved.id, seller, unresolved.supplier_tx);
    return "confirmed-failure";
  }
  // A Hedera transaction cannot reach consensus after its valid window (at most 180 seconds) and its ID cannot be
  // reused. A definitive Mirror Node 404 well after that window means the signed supplier payment never executed.
  if (record === null && supplierWindowClosed(unresolved.supplier_tx) &&
      await supplierRecordAbsent(unresolved.supplier_tx, seller)) {
    await recordReconciledSupplierFailure(unresolved.id, seller, unresolved.supplier_tx);
    return "never-executed";
  }
  return "unresolved";
}
