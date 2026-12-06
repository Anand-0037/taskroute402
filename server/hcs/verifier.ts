import {
  hcsConsensusTime, hcsEntityId, hcsHash, hcsRecord, maxHcsMessageBytes, parseHcsMessage,
  type HcsMessage, type HcsOrderMessage, type HcsSummaryMessage,
} from "./schema";

export const hcsMirrorOrigin = "https://testnet.mirrornode.hedera.com";
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;
const pageSize = 25;
const maximumPages = 4;
const maximumPageBytes = 110_000;
const readTimeoutMs = 8_000;

type IndexedMessage<T extends HcsMessage> = {
  message: T;
  sequenceNumber: number;
  consensusTimestamp: string;
};

export type HcsLedgerRead = {
  topicId: string;
  publications: Array<{ summary: IndexedMessage<HcsSummaryMessage>; orders: IndexedMessage<HcsOrderMessage>[] }>;
  coverageLimited: boolean;
};

type ReadOptions = {
  seller?: string;
  exportSha256?: string;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
};

function record(value: unknown): Record<string, unknown> | null {
  return hcsRecord(value) ? value : null;
}

export function configuredHcsTopicId(value = process.env.HEDERA_HCS_TOPIC_ID) {
  return typeof value === "string" && hcsEntityId.test(value) ? value : null;
}

function parseIndexedMessage(value: unknown, topicId: string, seller?: string): IndexedMessage<HcsMessage> | null {
  const row = record(value);
  if (!row || row.topic_id !== topicId || typeof row.sequence_number !== "number" ||
    !Number.isSafeInteger(row.sequence_number) || row.sequence_number < 1 ||
    typeof row.consensus_timestamp !== "string" || !hcsConsensusTime.test(row.consensus_timestamp) ||
    typeof row.message !== "string" || row.message.length > 1_368 ||
    row.message.length % 4 !== 0 || !base64Pattern.test(row.message)) return null;

  const chunk = row.chunk_info === undefined || row.chunk_info === null ? null : record(row.chunk_info);
  if (row.chunk_info != null && (!chunk || chunk.total !== 1 || chunk.number !== 1)) return null;
  const decoded = Buffer.from(row.message, "base64");
  if (!decoded.length || decoded.length > maxHcsMessageBytes || decoded.toString("base64") !== row.message) return null;
  try {
    const message = parseHcsMessage(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded)));
    if (!message || message.seller !== row.payer_account_id || (seller && message.seller !== seller)) return null;
    return { message, sequenceNumber: row.sequence_number, consensusTimestamp: row.consensus_timestamp };
  } catch {
    return null;
  }
}

async function readMirrorPage(response: Response) {
  if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("application/json") ||
    Number(response.headers.get("content-length")) > maximumPageBytes) {
    await response.body?.cancel();
    throw Error("Hedera Mirror Node did not return a ledger page.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytesRead = 0;
  let body = "";
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytesRead += part.value.byteLength;
      if (bytesRead > maximumPageBytes) throw Error("Hedera ledger page exceeded its size limit.");
      body += decoder.decode(part.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const parsed = record(JSON.parse(body + decoder.decode()));
  const links = record(parsed?.links);
  if (!Array.isArray(parsed?.messages) || parsed.messages.length > pageSize || !links ||
    (typeof links.next !== "string" && links.next !== null)) throw Error("Malformed Hedera ledger page.");
  return { rows: parsed.messages as unknown[], next: links.next };
}

function paginationTarget(path: string, next: string) {
  if (next.length > 500) throw Error("Invalid Hedera ledger pagination.");
  const url = new URL(next, hcsMirrorOrigin);
  if (url.origin !== hcsMirrorOrigin || url.pathname !== path || url.username || url.password || url.hash ||
    url.searchParams.get("limit") !== String(pageSize) || url.searchParams.get("order") !== "desc" ||
    ![...url.searchParams].every(([key]) => ["limit", "order", "sequencenumber", "timestamp"].includes(key)) ||
    new Set(url.searchParams.keys()).size !== [...url.searchParams].length ||
    !["sequencenumber", "timestamp"].some(key => url.searchParams.has(key))) {
    throw Error("Invalid Hedera ledger pagination.");
  }
  return url;
}

export async function readHcsLedger(topicId: string, options: ReadOptions = {}): Promise<HcsLedgerRead> {
  if (!configuredHcsTopicId(topicId) || (options.seller !== undefined && !hcsEntityId.test(options.seller)) ||
    (options.exportSha256 !== undefined && !hcsHash.test(options.exportSha256))) {
    throw Error("Invalid Hedera ledger configuration.");
  }
  const fetcher = options.fetcher ?? fetch;
  const deadline = AbortSignal.timeout(readTimeoutMs);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  const path = "/api/v1/topics/" + topicId + "/messages";
  let target: URL | null = new URL(path + "?limit=" + pageSize + "&order=desc", hcsMirrorOrigin);
  const visited = new Set<string>();
  const indexed = new Map<number, IndexedMessage<HcsMessage>>();
  for (let pageNumber = 0; target && pageNumber < maximumPages; pageNumber++) {
    if (visited.has(target.href)) throw Error("Hedera ledger pagination repeated.");
    visited.add(target.href);
    const response = await fetcher(target, { redirect: "error", signal, next: { revalidate: 20 },
      headers: { Accept: "application/json" } });
    const page = await readMirrorPage(response);
    for (const row of page.rows) {
      const item = parseIndexedMessage(row, topicId, options.seller);
      if (item && !indexed.has(item.sequenceNumber)) indexed.set(item.sequenceNumber, item);
    }
    target = page.next ? paginationTarget(path, page.next) : null;
  }

  const records = [...indexed.values()].sort((left, right) => right.sequenceNumber - left.sequenceNumber);
  const publications: HcsLedgerRead["publications"] = [];
  const included = new Set<string>();
  for (const summary of records) {
    const message = summary.message;
    if (message.type !== "taskroute.ledger" || included.has(message.exportSha256) ||
      (options.exportSha256 && options.exportSha256 !== message.exportSha256)) continue;
    included.add(message.exportSha256);
    const orders: IndexedMessage<HcsOrderMessage>[] = [];
    const orderIds = new Set<string>();
    for (const item of records) {
      const order = item.message;
      if (order.type === "taskroute.order" && item.sequenceNumber < summary.sequenceNumber &&
        order.exportSha256 === message.exportSha256 && order.seller === message.seller &&
        order.period.from === message.period.from && order.period.to === message.period.to && !orderIds.has(order.orderId)) {
        orderIds.add(order.orderId);
        orders.push({ ...item, message: order });
      }
    }
    publications.push({ summary: { ...summary, message }, orders });
  }
  return { topicId, publications, coverageLimited: target !== null };
}

export async function readConfiguredHcsLedger(exportSha256?: string) {
  const topicId = configuredHcsTopicId();
  if (!topicId) return null;
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID || undefined;
  return readHcsLedger(topicId, { seller, exportSha256 });
}
