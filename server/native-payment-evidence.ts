export const nativeObservationWindowMs = 5 * 60_000;

const terminalRejections = new Set([
  "INSUFFICIENT_ACCOUNT_BALANCE", "INVALID_SIGNATURE", "TRANSACTION_EXPIRED",
]);

type MirrorRow = Record<string, unknown>;

// Duplicate rows are never proof of failure for the original transaction.
export function nativeTransferRecord(payload: unknown, transaction: string, memo: string) {
  if (!payload || typeof payload !== "object") return { status: "unavailable" as const };
  const { transactions } = payload as { transactions?: unknown };
  if (!Array.isArray(transactions)) return { status: "unavailable" as const };
  const primary = transactions.filter((row): row is MirrorRow => Boolean(row && typeof row === "object" &&
    row.transaction_id === transaction && row.scheduled === false && row.nonce === 0 && row.result !== "DUPLICATE_TRANSACTION"));
  if (primary.length === 0) return { status: "unseen" as const };
  const [record] = primary;
  if (primary.length !== 1 || record.name !== "CRYPTOTRANSFER" || record.memo_base64 !== memo ||
      !Array.isArray(record.token_transfers) || record.token_transfers.length ||
      !Array.isArray(record.nft_transfers) || record.nft_transfers.length || !Array.isArray(record.transfers)) {
    return { status: "mismatch" as const };
  }
  if (record.result === "SUCCESS") return { status: "success-record" as const, record };
  if (typeof record.result === "string" && terminalRejections.has(record.result)) {
    return { status: "failure-record" as const, record };
  }
  return { status: "mismatch" as const };
}
