import { readFile, stat, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { entityId, feeCap, hcsWallet, observeMessage, prepareMessage, verifyTopic } from "../server/hcs/client";
import { prepareHcsPublication } from "../server/hcs/export";
import { publishHcsReport, totalPossibleFee } from "../server/hcs/publisher";
import { withHcsStore } from "../server/hcs/store";

const maxInputBytes = 8 * 1024 * 1024;

async function readReport(path: string) {
  const source = await stat(path);
  if (!source.isFile() || source.size === 0 || source.size > maxInputBytes) throw Error("Use a ledger report of at most 8 MB.");
  const bytes = await readFile(path);
  if (bytes.length > maxInputBytes) throw Error("Use a ledger report of at most 8 MB.");
  try { return JSON.parse(bytes.toString("utf8")); } catch { throw Error("Use an existing JSON export from npm run demo:ledger."); }
}

async function saveRedactedOutput(path: string, bytes: Buffer) {
  try { await writeFile(path, bytes, { mode: 0o600, flag: "wx" }); }
  catch (error) {
    if ((error as { code?: string })?.code !== "EEXIST") throw error;
    const saved = await stat(path);
    if (!saved.isFile() || saved.size !== bytes.length || !(await readFile(path)).equals(bytes)) {
      throw Error("Use a fresh output path so the existing file remains intact.");
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    execute: { type: "boolean" }, report: { type: "string" }, output: { type: "string" },
    "max-fee-tinybars": { type: "string" }, "max-total-fee-tinybars": { type: "string" },
  } });
  if (!values.report) throw Error("Use --report with an existing export from npm run demo:ledger.");
  const topic = process.env.HEDERA_HCS_TOPIC_ID?.trim();
  if (topic && !entityId.test(topic)) throw Error("HEDERA_HCS_TOPIC_ID must be a numeric testnet topic ID.");
  const offersFee = values["max-fee-tinybars"] !== undefined || values["max-total-fee-tinybars"] !== undefined;
  const limits = offersFee ? { perMessage: feeCap(values["max-fee-tinybars"]), total: feeCap(values["max-total-fee-tinybars"]) } : null;
  const plan = prepareHcsPublication(await readReport(values.report));
  const maxTotal = limits && totalPossibleFee(plan.messages.length, limits);

  if (!values.execute) {
    if (values.output) await saveRedactedOutput(values.output, plan.bytes);
    console.log(JSON.stringify({ dryRun: true, network: "hedera:testnet", seller: plan.seller, topicId: topic ?? null,
      reportSha256: plan.reportSha256, messageCount: plan.messages.length, outputBytes: plan.bytes.length,
      approvedMaximumFeesTinybars: maxTotal?.toString() ?? null }, null, 2));
    return;
  }

  if (!topic || !limits) throw Error("Set HEDERA_HCS_TOPIC_ID and both approved fee caps before using --execute.");
  const wallet = hcsWallet();
  if (wallet.account !== plan.seller) throw Error("The HCS report seller must match the operator's testnet seller.");
  const published = await withHcsStore(async store => {
    await store.initialize();
    return publishHcsReport(store, {
      approvedTopic: id => verifyTopic(id, wallet.key.publicKey.toStringRaw()),
      prepare: (id, payload, maxFee) => prepareMessage(wallet, id, payload, maxFee),
      observe: observeMessage,
    }, topic, plan, limits);
  });
  if (values.output && published.status === "confirmed") await saveRedactedOutput(values.output, plan.bytes);
  console.log(JSON.stringify({ network: "hedera:testnet", ...published }, null, 2));
  if (published.status !== "confirmed") process.exitCode = 1;
}

main().catch(error => {
  const message = error instanceof Error ? error.message : "";
  console.error(/^(Set |Use |HEDERA_HCS_TOPIC_ID|HCS publication uses|The HCS report seller|The approved total fee cap|The configured testnet topic|The seller key encoding)/.test(message)
    ? message : "HCS publication stopped. Verify the reconciled input report and operator configuration. Existing submissions resume by their original transaction IDs.");
  process.exitCode = 1;
});
