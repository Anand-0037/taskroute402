import assert from "node:assert/strict";
import { test } from "node:test";
import { refundReceipt, supplierTransferFailed } from "../server/refunds";

const seller = "0.0.1234";
const buyer = "0.0.4567";
const id = seller + "-1796400000-123400000";
const transaction = {
  transaction_id: id,
  name: "CRYPTOTRANSFER",
  result: "SUCCESS",
  nonce: 0,
  scheduled: false,
  charged_tx_fee: 240000,
  consensus_timestamp: "1796400001.123400000",
  token_transfers: [],
  nft_transfers: [],
  transfers: [
    { account: seller, amount: -2240000 },
    { account: buyer, amount: 2000000 },
    { account: "0.0.98", amount: 240000 },
  ],
};

test("refund requires the original testnet transfer and full value, including seller-paid fee", () => {
  assert.deepEqual(refundReceipt({ transactions: [transaction] }, id, seller, buyer, "2000000"), {
    status: "confirmed",
    fee: "240000",
  });
  assert.deepEqual(refundReceipt({ transactions: [transaction] }, id, seller, buyer, "1000000"), { status: "mismatch" });
  assert.deepEqual(refundReceipt({ transactions: [transaction] }, id, seller, "0.0.8888", "2000000"), { status: "mismatch" });
  assert.deepEqual(refundReceipt({ transactions: [transaction] }, id, buyer, seller, "2000000"), { status: "mismatch" });
  assert.deepEqual(refundReceipt({ transactions: [{ ...transaction, result: "INSUFFICIENT_ACCOUNT_BALANCE" }] },
    id, seller, buyer, "2000000"), { status: "mismatch" });
  assert.deepEqual(refundReceipt({ transactions: [{ ...transaction, nonce: 1 }] }, id, seller, buyer, "2000000"), { status: "unseen" });
  assert.deepEqual(refundReceipt({ transactions: [{ ...transaction, result: "DUPLICATE_TRANSACTION" }, transaction] }, id, seller, buyer, "2000000"), {
    status: "confirmed",
    fee: "240000",
  });
});

test("refund replacement evidence requires a unique terminal result without principal or tokens moved", () => {
  const failed = { ...transaction, result: "INSUFFICIENT_ACCOUNT_BALANCE",
    transfers: [{ account: seller, amount: -240000 }, { account: "0.0.98", amount: 240000 }] };
  const check = (...transactions: unknown[]) => refundReceipt({ transactions }, id, seller, buyer, "2000000");
  assert.deepEqual(check(failed), { status: "failed", fee: "240000",
    consensusTimestamp: transaction.consensus_timestamp, failureCode: "INSUFFICIENT_ACCOUNT_BALANCE" });
  assert.deepEqual(check(), { status: "unseen" });
  assert.deepEqual(check({ ...failed, result: "DUPLICATE_TRANSACTION" }), { status: "unseen" });
  assert.deepEqual(check(failed, { ...failed, result: "DUPLICATE_TRANSACTION" }), { status: "mismatch" });
  assert.deepEqual(check(failed, transaction), { status: "mismatch" });
  assert.deepEqual(check({ ...failed, result: "BUSY" }), { status: "mismatch" });
  assert.deepEqual(check({ ...failed, token_transfers: [{ token_id: "0.0.999" }] }), { status: "mismatch" });
  assert.deepEqual(check({ ...failed, transaction_id: buyer + "-1796400000-123400000" }), { status: "unseen" });
});

test("only a definitive failed supplier transfer without a debit permits refund", () => {
  const failed = { ...transaction, result: "INSUFFICIENT_ACCOUNT_BALANCE", transfers: [] };
  const check = (transactions: unknown[]) => supplierTransferFailed({ transactions }, id, seller, buyer);
  assert.equal(check([failed]), true);
  assert.equal(check([]), false);
  assert.equal(check([{ ...failed, result: "DUPLICATE_TRANSACTION" }]), false);
  assert.equal(check([{ ...failed, transfers: transaction.transfers }]), false);
  assert.equal(check([failed, transaction]), false);
  assert.equal(check([failed, { ...transaction, scheduled: undefined, nonce: undefined }]), false);
  assert.equal(check([{ ...failed, transaction_id: id + "0" }]), false);
  assert.equal(check([{ ...failed, nonce: 1 }]), false);
  assert.equal(check([{ ...failed, transfers: undefined }]), false);
});
