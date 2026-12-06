export const orderDbConnectTimeoutMs = 8_000;
export const orderDbStatementTimeoutMs = 3_000;
export const orderDbQueryTimeoutMs = 4_000;

export const identityMirrorTimeoutMs = 5_000;
export const buyerMirrorTimeoutMs = 3_500;
export const supplierQuoteTimeoutMs = 3_500;
export const supplierQuoteAttempts = 2;
export const vouchMirrorTimeoutMs = 4_500;
export const rhizoQuoteTimeoutMs = 8_000;
export const rhizoQuoteAttempts = 2;
// Reasoning LLM suppliers (e.g. Rhizo nemotron) can take well over 18 s. Rhizo settles payment before answering,
// so a short timeout loses a paid result. The progress limit below is derived from this value.
export const supplierPurchaseTimeoutMs = 60_000;
export const supplierMirrorTimeoutMs = 4_000;
export const supplierMirrorAttempts = 7;
export const supplierMirrorRetryDelayMs = 1_200;
export const refundRequestTimeoutMs = 12_000;
export const refundRetryBackoffMs = 250;
export const refundMirrorTimeoutMs = 4_500;
export const heartbeatIntervalMs = 10_000;
export const workerIdleMs = 2_000;

// Pool acquisition and the client-side query deadline are sequential. The shorter
// PostgreSQL statement timeout cancels an in-flight query before the client deadline.
const dbOperationMs = orderDbConnectTimeoutMs + orderDbQueryTimeoutMs;
const oracleQuoteMs = supplierQuoteAttempts * supplierQuoteTimeoutMs;
const vouchQuoteMs = oracleQuoteMs + 2 * vouchMirrorTimeoutMs; // Rate and token balance.
const supplierObservationMs = supplierMirrorAttempts * supplierMirrorTimeoutMs +
  (supplierMirrorAttempts - 1) * supplierMirrorRetryDelayMs;
const briefSettlementWriteMs = orderDbConnectTimeoutMs + 6 * orderDbQueryTimeoutMs; // Five statements and possible rollback.
const refundFailureWriteMs = orderDbConnectTimeoutMs + 7 * orderDbQueryTimeoutMs; // Six statements and possible rollback.

// Each span ends at a completed queue checkpoint in scripts/worker.ts or its work
// handlers. These are awaited I/O budgets; exceeding one does not restart a payment.
export const workerProgressPhasesMs = {
  housekeeping: workerIdleMs + identityMirrorTimeoutMs + 3 * dbOperationMs,
  buyerReconciliation: 3 * dbOperationMs + buyerMirrorTimeoutMs,
  supplierPreparation: 3 * dbOperationMs + Math.max(rhizoQuoteAttempts * rhizoQuoteTimeoutMs, oracleQuoteMs, vouchQuoteMs),
  supplierPurchase: supplierPurchaseTimeoutMs + 2 * dbOperationMs,
  supplierObservation: supplierObservationMs,
  supplierDisposition: briefSettlementWriteMs + dbOperationMs,
  briefReconciliation: dbOperationMs + supplierMirrorTimeoutMs + briefSettlementWriteMs,
  refund: refundRequestTimeoutMs + refundMirrorTimeoutMs + refundFailureWriteMs, // Request budget includes the one backoff.
};

// A just-completed checkpoint may wait through one heartbeat interval, an identity
// refresh and a heartbeat DB write before the web process can observe it.
const heartbeatPublicationMs = heartbeatIntervalMs + identityMirrorTimeoutMs + dbOperationMs;
export const workerQueueProgressSeconds =
  Math.ceil((Math.max(...Object.values(workerProgressPhasesMs)) + heartbeatPublicationMs) / 1000);
