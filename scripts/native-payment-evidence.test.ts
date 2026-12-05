import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeTransferRecord } from "../server/native-payment-evidence";

const transaction = "0.0.1234-1999000000-000000001";
const memo = "fixture-memo";
const record = {
  transaction_id: transaction, scheduled: false, nonce: 0, name: "CRYPTOTRANSFER",
  memo_base64: memo, token_transfers: [], nft_transfers: [], transfers: [], result: "SUCCESS",
};
const observe = (...transactions: unknown[]) => nativeTransferRecord({ transactions }, transaction, memo).status;

test("retains exact success evidence even when Mirror includes a duplicate record", () => {
  assert.equal(observe(record, { ...record, result: "DUPLICATE_TRANSACTION" }), "success-record");
});

test("distinguishes a reported terminal rejection from absent or ambiguous evidence", () => {
  assert.equal(observe({ ...record, result: "INSUFFICIENT_ACCOUNT_BALANCE" }), "failure-record");
  assert.equal(observe({ ...record, result: "BUSY" }), "mismatch");
  assert.equal(observe({ ...record, result: "DUPLICATE_TRANSACTION" }), "unseen");
  assert.equal(observe({ ...record, nonce: 1 }), "unseen");
  assert.equal(observe({ ...record, memo_base64: "unknown" }), "mismatch");
  assert.equal(observe(record, { ...record, result: "INSUFFICIENT_ACCOUNT_BALANCE" }), "mismatch");
  assert.equal(observe(), "unseen");
  assert.equal(nativeTransferRecord({ missing: true }, transaction, memo).status, "unavailable");
});
