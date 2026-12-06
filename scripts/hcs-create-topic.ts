import { parseArgs } from "node:util";
import { entityId, feeCap, hcsSeller, hcsTopicMemo, hcsWallet, observeTopicCreation, prepareTopicCreation } from "../server/hcs/client";
import { createHcsTopic } from "../server/hcs/publisher";
import { withHcsStore } from "../server/hcs/store";

async function main() {
  const { values } = parseArgs({ options: {
    execute: { type: "boolean" }, status: { type: "boolean" }, "max-fee-tinybars": { type: "string" },
  } });
  const configuredTopic = process.env.HEDERA_HCS_TOPIC_ID?.trim();
  if (configuredTopic && !entityId.test(configuredTopic)) throw Error("HEDERA_HCS_TOPIC_ID must be a numeric testnet topic ID.");
  const cap = values["max-fee-tinybars"] === undefined ? null : feeCap(values["max-fee-tinybars"]);
  if (values.status && (values.execute || cap)) throw Error("Use --status by itself.");
  const describe = { network: "hedera:testnet", operation: "create HCS topic", topicMemo: hcsTopicMemo,
    restrictedSubmitKey: "configured seller", adminKey: null, customFees: [], maximumFeeTinybars: cap?.toString() ?? null };

  if (!values.status && !values.execute) {
    const seller = process.env.HEDERA_SELLER_ACCOUNT_ID?.trim() ?? "";
    console.log(JSON.stringify({ dryRun: true, ...describe, seller: entityId.test(seller) ? seller : null,
      configuredTopic: configuredTopic ?? null }, null, 2));
    return;
  }

  if (values.execute && configuredTopic) throw Error("A topic is already configured. Use --status for its recorded creation.");
  if (values.execute && !cap) throw Error("Topic creation requires --execute and an approved --max-fee-tinybars.");
  const wallet = values.execute ? hcsWallet() : null;
  const state = await withHcsStore(async store => {
    if (!wallet || !cap) return store.creation(hcsSeller());
    await store.initialize();
    return createHcsTopic(store, {
      prepare: maxFee => prepareTopicCreation(wallet, maxFee), observe: observeTopicCreation,
    }, wallet.account, wallet.key.publicKey.toStringRaw().toLowerCase(), cap);
  });
  console.log(JSON.stringify({ ...describe, configuredTopic: configuredTopic ?? null, seller: state?.seller ?? hcsSeller(),
    status: state?.status ?? "not-recorded", transactionId: state?.transaction_id ?? null, topicId: state?.topic_id ?? null,
    consensusTimestamp: state?.consensus_timestamp ?? null, feeTinybars: state?.fee_tinybars ?? null }, null, 2));
  if (values.execute && state?.status !== "confirmed") process.exitCode = 1;
}

main().catch(error => {
  // pg and the SDK can include connection or wallet data in their raw error objects.
  console.error(error instanceof Error && /^(Set |Use |HEDERA_HCS_TOPIC_ID|Topic creation requires|A topic is already configured|HCS publication uses|The seller key encoding)/.test(error.message)
    ? error.message : "HCS topic operation failed. Check the operator configuration and rerun with the same fee cap to recover any recorded transaction.");
  process.exitCode = 1;
});
