import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { parseArgs } from "node:util";
import { configuredHcsTopicId, readHcsLedger } from "../server/hcs/verifier";

const maxExportBytes = 8 * 1024 * 1024;

async function hashExport(path: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length;
    if (bytes > maxExportBytes) throw Error("The export exceeds the 8 MiB verification limit.");
    hash.update(chunk);
  }
  if (!bytes) throw Error("The export is empty.");
  return hash.digest("hex");
}

async function main() {
  const { values } = parseArgs({ options: {
    topic: { type: "string" }, "sha256": { type: "string" }, file: { type: "string" },
  } });
  const topic = configuredHcsTopicId(values.topic);
  if (!topic) throw Error("Set HEDERA_HCS_TOPIC_ID or pass a Hedera testnet topic with --topic.");
  const expected = values.sha256;
  if (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected)) throw Error("Pass a lowercase SHA-256 hash.");
  const fileHash = values.file ? await hashExport(values.file) : undefined;
  if (fileHash && expected && fileHash !== expected) throw Error("The file does not match the expected SHA-256 hash.");
  const selectedHash = expected ?? fileHash;
  const result = await readHcsLedger(topic, { exportSha256: selectedHash });
  console.log(JSON.stringify({ ...result, fileSha256: fileHash }, null, 2));
  if (selectedHash && !result.publications.length) {
    console.error(result.coverageLimited
      ? "No match found within the Mirror Node pages checked."
      : "No confirmed HCS report matches that SHA-256 hash.");
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not verify the HCS export.");
  process.exitCode = 1;
});
