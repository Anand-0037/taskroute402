import { AccountId, Client, Hbar, PrivateKey, PublicKey, TopicCreateTransaction, TopicMessageSubmitTransaction,
  TransactionId, type Transaction } from "@hiero-ledger/sdk";
import { hcsConsensusTime as consensusTime, hcsEntityId as entityId, hcsTransactionId as mirrorId, maxHcsMessageBytes } from "./schema";

export { entityId };

const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
export const hcsTopicMemo = "TaskRoute 402 financial audit";

export type HcsWallet = { account: string; key: PrivateKey };
export type HcsEvidence = { transactionId: string; consensusTimestamp: string; feeTinybars: string };
export type HcsMessageEvidence = HcsEvidence & { sequenceNumber: string };
export type HcsTopicEvidence = HcsEvidence & { topicId: string };
export type Observation<T> = { status: "pending" } | { status: "review"; reason: string; feeTinybars?: string } | { status: "confirmed"; evidence: T };
export type PreparedHcsTransaction = { transactionId: string; submit: () => Promise<void> };

function publicKeyHex(input: unknown) {
  if (typeof input !== "string" || !/^[0-9a-f]{64,200}$/i.test(input)) return null;
  try { return PublicKey.fromString(input).toStringRaw().toLowerCase(); } catch { return null; }
}

export function hcsSeller() {
  const account = process.env.HEDERA_SELLER_ACCOUNT_ID?.trim() ?? "";
  if (!entityId.test(account)) throw Error("Set HEDERA_SELLER_ACCOUNT_ID to the numeric testnet seller account.");
  return account;
}

export function hcsWallet(): HcsWallet {
  const account = hcsSeller();
  const key = process.env.HEDERA_SELLER_PRIVATE_KEY?.trim();
  if (!key) throw Error("Set the seller signing key on the operator machine.");
  const configuredNetwork = process.env.HEDERA_NETWORK;
  if (configuredNetwork && configuredNetwork !== "hedera:testnet") throw Error("HCS publication uses Hedera testnet.");
  try { return { account, key: PrivateKey.fromString(key) }; } catch { throw Error("The seller key encoding is invalid."); }
}

export function feeCap(value: string | undefined) {
  if (!value || !/^[1-9]\d{0,14}$/.test(value)) throw Error("Use a positive integer tinybar fee cap.");
  return BigInt(value);
}

function normalizedId(value: string) {
  const sdk = /^(0\.0\.[1-9]\d{0,18})@(\d{9,12})\.(\d{9})$/.exec(value);
  const formatted = sdk ? sdk.slice(1).join("-") : value;
  if (!mirrorId.test(formatted)) throw Error("Invalid HCS transaction ID.");
  return formatted;
}

function prepare(wallet: HcsWallet, transaction: Transaction, maxFee: bigint): PreparedHcsTransaction {
  const transactionId = TransactionId.generate(AccountId.fromString(wallet.account));
  const id = normalizedId(transactionId.toString());
  return { transactionId: id, async submit() {
    const client = Client.forTestnet().setGrpcDeadline(9_500).setRequestTimeout(10_000)
      .setMaxAttempts(1).setMirrorNetwork([]);
    try {
      const signed = await transaction.setTransactionId(transactionId).setRegenerateTransactionId(false)
        .setTransactionValidDuration(120).setMaxTransactionFee(Hbar.fromTinybars(maxFee.toString()))
        .freezeWith(client).sign(wallet.key);
      if (normalizedId(signed.transactionId?.toString() ?? "") !== id) throw Error("The HCS transaction ID changed.");
      await signed.execute(client);
    } finally {
      client.close();
    }
  } };
}

export function prepareTopicCreation(wallet: HcsWallet, maxFee: bigint) {
  return prepare(wallet, new TopicCreateTransaction().setSubmitKey(wallet.key.publicKey).setTopicMemo(hcsTopicMemo), maxFee);
}

export function prepareMessage(wallet: HcsWallet, topicId: string, bytes: Buffer, maxFee: bigint) {
  if (!entityId.test(topicId) || !bytes.length || bytes.length > maxHcsMessageBytes) throw Error("Invalid HCS topic or message size.");
  // The application wants one consensus transaction and one message per record.
  return prepare(wallet, new TopicMessageSubmitTransaction().setTopicId(topicId)
    .setMessage(bytes).setChunkSize(maxHcsMessageBytes).setMaxChunks(1), maxFee);
}

async function mirrorJson(path: string) {
  try {
    const response = await fetch(mirror + path, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5_000) });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    return await response.json();
  } catch {
    return null;
  }
}

export async function verifyTopic(topicId: string, submitKey: string) {
  if (!entityId.test(topicId)) return false;
  const topic = await mirrorJson("/topics/" + topicId);
  return topic?.topic_id === topicId && topic?.deleted === false && topic?.admin_key === null &&
    topic.fee_schedule_key === null && Array.isArray(topic.custom_fees?.fixed_fees) &&
    topic.custom_fees.fixed_fees.length === 0 && publicKeyHex(topic.submit_key?.key) === submitKey.toLowerCase();
}

async function observeTransaction(transactionId: string, transactionName: string): Promise<Observation<HcsEvidence & { entityId: string }>> {
  if (!mirrorId.test(transactionId)) return { status: "review", reason: "Invalid stored Hedera transaction ID." };
  const result = await mirrorJson("/transactions/" + transactionId + "?nonce=0&scheduled=false");
  const rows = Array.isArray(result?.transactions) ? result.transactions.filter((row: Record<string, unknown> | null) =>
    row?.transaction_id === transactionId && row.nonce === 0 && row.scheduled === false && row.result !== "DUPLICATE_TRANSACTION") : [];
  if (!rows.length) return { status: "pending" };
  if (rows.length !== 1 || rows[0].name !== transactionName) return { status: "review", reason: "Unexpected Hedera transaction evidence." };
  const row = rows[0];
  if (!Number.isSafeInteger(row.charged_tx_fee) || row.charged_tx_fee < 0) return { status: "review", reason: "Hedera returned an invalid fee." };
  if (row.result !== "SUCCESS") return { status: "review", reason: "The recorded Hedera transaction did not succeed.", feeTinybars: String(row.charged_tx_fee) };
  if (typeof row.consensus_timestamp !== "string" || !consensusTime.test(row.consensus_timestamp) ||
      typeof row.entity_id !== "string" || !entityId.test(row.entity_id)) {
    return { status: "review", reason: "Hedera did not return complete consensus evidence." };
  }
  return { status: "confirmed", evidence: {
    transactionId, consensusTimestamp: row.consensus_timestamp, feeTinybars: String(row.charged_tx_fee), entityId: row.entity_id,
  } };
}

export async function observeTopicCreation(transactionId: string, expectedSubmitKey: string): Promise<Observation<HcsTopicEvidence>> {
  const located = await observeTransaction(transactionId, "CONSENSUSCREATETOPIC");
  if (located.status !== "confirmed") return located;
  const { entityId: topicId, ...evidence } = located.evidence;
  if (!await verifyTopic(topicId, expectedSubmitKey)) return { status: "pending" };
  return { status: "confirmed", evidence: { ...evidence, topicId } };
}

export async function observeMessage(transactionId: string, topicId: string, seller: string, bytes: Buffer): Promise<Observation<HcsMessageEvidence>> {
  const located = await observeTransaction(transactionId, "CONSENSUSSUBMITMESSAGE");
  if (located.status !== "confirmed") return located;
  const { entityId: actualTopic, ...evidence } = located.evidence;
  if (actualTopic !== topicId) return { status: "review", reason: "The HCS transaction targeted a different topic.", feeTinybars: evidence.feeTinybars };
  const message = await mirrorJson("/topics/messages/" + evidence.consensusTimestamp);
  if (!message) return { status: "pending" };
  const sequence = message.sequence_number;
  const initial = message.chunk_info?.initial_transaction_id;
  const initialId = typeof initial === "string" ? initial :
    initial?.nonce === 0 && initial?.scheduled === false && typeof initial.transaction_valid_start === "string"
      ? initial.account_id + "-" + initial.transaction_valid_start.replace(".", "-") : null;
  if (message.topic_id !== topicId || message.consensus_timestamp !== evidence.consensusTimestamp ||
      message.payer_account_id !== seller || message.message !== bytes.toString("base64") ||
      !Number.isSafeInteger(sequence) || sequence <= 0 ||
      (message.chunk_info && (message.chunk_info.number !== 1 || message.chunk_info.total !== 1 ||
        initialId !== transactionId))) {
    return { status: "review", reason: "The HCS message did not match the recorded publication.", feeTinybars: evidence.feeTinybars };
  }
  return { status: "confirmed", evidence: { ...evidence, sequenceNumber: String(sequence) } };
}
