import { setTimeout as pause } from "node:timers/promises";
import type { HcsMessageEvidence, HcsTopicEvidence, Observation, PreparedHcsTransaction } from "./client";
import type { FeeLimits, HcsPublicationPlan, HcsStore } from "./store";

export function totalPossibleFee(messageCount: number, limits: FeeLimits) {
  const maximum = BigInt(messageCount) * limits.perMessage;
  if (messageCount < 1 || limits.perMessage <= 0n || limits.total <= 0n || maximum > limits.total) {
    throw Error("The approved total fee cap does not cover all HCS messages at the per-message cap.");
  }
  return maximum;
}

type MessageChain = {
  approvedTopic: (topicId: string) => Promise<boolean>;
  prepare: (topicId: string, bytes: Buffer, maxFee: bigint) => PreparedHcsTransaction;
  observe: (transactionId: string, topicId: string, seller: string, bytes: Buffer) => Promise<Observation<HcsMessageEvidence>>;
};
type TopicChain = {
  prepare: (maxFee: bigint) => PreparedHcsTransaction;
  observe: (transactionId: string, expectedSubmitKey: string) => Promise<Observation<HcsTopicEvidence>>;
};

async function reconcile<T>(observe: () => Promise<Observation<T>>, newSubmission: boolean) {
  let state = await observe();
  for (const wait of (newSubmission ? [750, 1_500, 3_000] : [])) {
    if (state.status !== "pending") break;
    await pause(wait);
    state = await observe();
  }
  return state;
}

function checkFee<T extends { feeTinybars: string }>(observation: Observation<T>, cap: bigint): Observation<T> {
  const amount = observation.status === "confirmed" ? observation.evidence.feeTinybars
    : observation.status === "review" ? observation.feeTinybars : undefined;
  if (!amount || BigInt(amount) <= cap) return observation;
  return { status: "review", reason: "The transaction fee exceeded the approved cap.", feeTinybars: amount };
}

export async function publishHcsReport(store: HcsStore, chain: MessageChain, topicId: string,
  plan: HcsPublicationPlan, limits: FeeLimits) {
  totalPossibleFee(plan.messages.length, limits);
  if (plan.messages.at(-1)?.key !== "summary" || plan.messages.filter(message => message.key === "summary").length !== 1) {
    throw Error("The HCS publication must end with one period summary.");
  }
  const stored = await store.prepare(topicId, plan, limits);
  if (stored.some(message => message.status === "review") || stored.every(message => message.status === "confirmed")) {
    return store.report(topicId, plan.reportSha256);
  }
  let verifiedTopic = false;
  for (const message of stored) {
    if (message.status === "confirmed") continue;
    let transactionId = message.transaction_id;
    const newSubmission = transactionId === null;
    if (transactionId === null) {
      if (!verifiedTopic) {
        verifiedTopic = await chain.approvedTopic(topicId);
        if (!verifiedTopic) throw Error("The configured testnet topic could not be verified as the seller's immutable, fee-free topic.");
      }
      const prepared = chain.prepare(topicId, message.bytes, limits.perMessage);
      if (!await store.claimMessage(topicId, plan.reportSha256, message.message_key, prepared.transactionId)) break;
      transactionId = prepared.transactionId;
      // The original ID is durable before any signing or submission. After an interruption,
      // a rerun observes that ID. It cannot claim a new transaction for the same message.
      await prepared.submit().catch(() => undefined);
    }

    const id = transactionId;
    const observation = checkFee(await reconcile(() => chain.observe(id, topicId, plan.seller, message.bytes), newSubmission), limits.perMessage);
    if (observation.status === "pending") break;
    await store.recordMessage(topicId, plan.reportSha256, message.message_key, id, observation);
    if (observation.status === "review") break;
  }
  return store.report(topicId, plan.reportSha256);
}

export async function createHcsTopic(store: HcsStore, chain: TopicChain, seller: string, submitKey: string, maxFee: bigint) {
  let state = await store.creation(seller);
  let newSubmission = false;
  if (!state) {
    const prepared = chain.prepare(maxFee);
    newSubmission = await store.claimCreation(seller, prepared.transactionId, submitKey, maxFee);
    if (newSubmission) await prepared.submit().catch(() => undefined);
    state = await store.creation(seller);
  }
  if (!state || state.submit_key !== submitKey || state.max_fee !== maxFee.toString()) {
    throw Error("Use the original seller key and fee cap to reconcile the recorded topic creation.");
  }
  if (state.status === "pending") {
    const id = state.transaction_id;
    const observation = checkFee(await reconcile(() => chain.observe(id, submitKey), newSubmission), maxFee);
    if (observation.status !== "pending") await store.recordCreation(seller, id, observation);
  }
  return store.creation(seller);
}
