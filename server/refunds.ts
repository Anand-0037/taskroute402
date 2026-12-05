import { Client, Hbar, TransactionId, TransferTransaction, type PrivateKey } from "@x402/hedera";
import {
  beginRefundAttempt,
  claimRefundOrder,
  claimRefundRecovery,
  claimSupplierReconciliationForRefund,
  finishRefundAttempt,
  holdRefundAttempt,
  recordReconciledSupplierDebit,
  recordReconciledSupplierFailure,
} from "./orders";
import { mirrorAccountNet, mirrorTransferAmount, mirrorContainsSupplierTransfer, supplierTransactionKey } from "./worker-supplier";

const mirrorEndpoint = "https://testnet.mirrornode.hedera.com/api/v1/transactions/";
const oracleRecipient = "0.0.11716440";
const refundTransactionDuration = 120;
const mirrorGraceMs = 60_000;
const accountPattern = /^0\.0\.[1-9]\d*$/;

type Wallet = { account: string; key: PrivateKey };
type RefundOrder = NonNullable<Awaited<ReturnType<typeof claimRefundOrder>>>;
type RefundReceipt =
  | { status: "confirmed"; fee: string }
  | { status: "unseen" | "failed" | "mismatch" };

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

  let matchedStatus: RefundReceipt = { status: "unseen" };
  for (const value of rows) {
    if (typeof value !== "object" || value === null) continue;
    const row = value as Record<string, unknown>;
    if (row.scheduled === true || Number(row.nonce ?? 0) !== 0 || typeof row.transaction_id !== "string" ||
      supplierTransactionKey(row.transaction_id) !== transaction) continue;
    if (row.result !== "SUCCESS") {
      if (matchedStatus.status === "unseen") matchedStatus = { status: "failed" };
      continue;
    }
    const fee = mirrorTransferAmount(row.charged_tx_fee);
    if (row.name === "CRYPTOTRANSFER" && fee !== null && fee >= 0n && Array.isArray(row.transfers) &&
      mirrorAccountNet(row.transfers, seller) === -expected - fee && mirrorAccountNet(row.transfers, buyer) === expected) {
      return { status: "confirmed", fee: fee.toString() };
    }
    matchedStatus = { status: "mismatch" };
  }
  return matchedStatus;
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
      signal: AbortSignal.timeout(4500),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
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
  } else if (receipt.status !== "unseen" || observationExpired(transaction)) {
    await holdRefundAttempt(order.id, seller, transaction, receipt.status === "failed"
      ? "The recorded testnet refund transaction failed. Review the transaction before any further action."
      : "The exact testnet refund is not confirmed. The original transaction ID is retained for reconciliation.");
  }
}

async function signAndSendRefund(order: RefundOrder, wallet: Wallet) {
  const buyer = order.buyer_account;
  const amount = mirrorTransferAmount(order.amount);
  if (!accountPattern.test(buyer) || buyer === wallet.account || amount === null || amount <= 0n) {
    await holdRefundAttempt(order.id, wallet.account, null, "The refund recipient or amount is invalid.");
    return;
  }

  const client = Client.forTestnet().setRequestTimeout(12000).setMaxAttempts(1);
  let transaction: string | null = null;
  try {
    const refund = new TransferTransaction()
      .setTransactionId(TransactionId.generate(wallet.account))
      .setTransactionValidDuration(refundTransactionDuration)
      .setRegenerateTransactionId(false)
      .setMaxTransactionFee(Hbar.fromTinybars("5000000"))
      .addHbarTransfer(wallet.account, Hbar.fromTinybars((-amount).toString()))
      .addHbarTransfer(buyer, Hbar.fromTinybars(amount.toString()))
      .freezeWith(client);
    const signed = await refund.sign(wallet.key);
    const id = supplierTransactionKey(signed.transactionId?.toString() ?? "");
    if (!id) throw new Error("Could not read the signed refund transaction ID");
    if (!await beginRefundAttempt(order.id, wallet.account, buyer, amount.toString(), id)) return;
    transaction = id;

    try {
      const result = await signed.execute(client);
      if (supplierTransactionKey(result.transactionId.toString()) === transaction) {
        await result.getReceipt(client);
      }
    } catch {
      // Submission may have completed before an error reached this process.
    }
  } catch {
    if (!transaction) {
      await holdRefundAttempt(order.id, wallet.account, null, "Could not prepare the testnet refund before submission.");
    }
  } finally {
    client.close();
  }

  if (transaction) await reconcileRefund(order, wallet.account, transaction);
}

export async function runRefundWorkerOnce(wallet: Wallet): Promise<boolean> {
  const recovery = await claimRefundRecovery(wallet.account);
  if (recovery?.refund_tx) {
    await reconcileRefund(recovery, wallet.account, recovery.refund_tx);
    return true;
  }

  const eligible = await claimRefundOrder(wallet.account);
  if (eligible) {
    await signAndSendRefund(eligible, wallet);
    return true;
  }

  const unresolved = await claimSupplierReconciliationForRefund(wallet.account);
  if (!unresolved) return false;
  const record = await readTestnetRecord(unresolved.supplier_tx);
  if (mirrorContainsSupplierTransfer(record, unresolved.supplier_tx, wallet.account, oracleRecipient, unresolved.supplier_intent)) {
    await recordReconciledSupplierDebit(unresolved.id, wallet.account, unresolved.supplier_tx);
  } else if (supplierTransferFailed(record, unresolved.supplier_tx, wallet.account, oracleRecipient)) {
    await recordReconciledSupplierFailure(unresolved.id, wallet.account, unresolved.supplier_tx);
  }
  return true;
}
