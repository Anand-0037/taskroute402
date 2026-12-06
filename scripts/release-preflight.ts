import { pathToFileURL } from "node:url";
import { marketSnapshot, paymentNetwork, rhizoChat } from "../lib/capabilities";
import { composedWorkId } from "../lib/composed-work";
import { scoutbookFeed } from "../lib/scoutbook-task";
import { matchesCheckoutRelease, releaseCommit } from "../server/readiness-observations";
import { workerHeartbeatSeconds, workerProtocolVersion } from "../server/worker-readiness";
import { workerQueueProgressSeconds } from "../server/worker-timing";

type Flow = "snapshot" | "scoutbook-composition";
type Options = { origin: string; commit?: string; flow: Flow; phase: "active" | "paused" };
type Check = { name: string; passed: boolean; detail: string };
type PublicObject = Record<string, unknown>;

const scoutbookTask = scoutbookFeed.exampleTask + ", then summarize the shortlist in two sentences";
const snapshotTask = "Get a current BTC/USD market snapshot";
const maxPublicBytes = 64 * 1024;
const readinessFlags = [
  "checkoutAvailable", "rhizoCheckoutAvailable", "conditionalCheckoutAvailable",
  "composedCheckoutAvailable", "mixedCheckoutAvailable", "scoutbookCheckoutAvailable",
] as const;
const paymentHeaders = ["payment-required", "payment-signature", "payment-response", "x-payment",
  "x-payment-required", "x-payment-response"];
const persistentFields = new Set(["quote", "quoteId", "checkoutPath", "orderId", "accessToken", "paymentRequired",
  "paymentSignature", "paymentResponse", "transaction", "paymentTransaction"]);

function record(value: unknown): PublicObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as PublicObject : undefined;
}

function validateOrigin(value: string) {
  const origin = URL.parse(value);
  const loopback = origin && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (!origin || value !== value.trim() || origin.username || origin.password || origin.pathname !== "/" ||
      value.includes("?") || value.includes("#") || (origin.protocol !== "https:" && !(loopback && origin.protocol === "http:"))) {
    throw Error("Pass an HTTPS origin or a local loopback HTTP origin with no credentials, path, query, or fragment.");
  }
  return origin.origin;
}

export function parseReleasePreflightArgs(argv: readonly string[]): Options {
  let url: string | undefined;
  let commit: string | undefined;
  let flow: Flow = "scoutbook-composition";
  let phase: Options["phase"] = "active";
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i += 2) {
    const option = argv[i];
    const value = argv[i + 1];
    if (!value || seen.has(option)) throw Error("Each release preflight option must have one value.");
    seen.add(option);
    if (option === "--url") url = value;
    else if (option === "--commit") {
      commit = releaseCommit(value) ?? undefined;
      if (!commit) throw Error("Pass a full 40-character Git commit SHA.");
    } else if (option === "--flow" && (value === "snapshot" || value === "scoutbook-composition")) flow = value;
    else if (option === "--phase" && (value === "active" || value === "paused")) phase = value;
    else throw Error("Use --url <origin> [--commit <40-character SHA>] [--flow snapshot|scoutbook-composition] [--phase active|paused].");
  }
  if (!url) throw Error("Pass --url with the origin to verify.");
  return { origin: validateOrigin(url), commit, flow, phase };
}

async function readPublicJson(response: Response): Promise<PublicObject> {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw Error("Expected a JSON response.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let bytes = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxPublicBytes) throw Error("The public response exceeded the 64 KiB limit.");
      bytes += decoder.decode(value, { stream: true });
    }
    const result: unknown = JSON.parse(bytes + decoder.decode());
    const object = record(result);
    if (!object) throw Error("Expected a JSON object.");
    return object;
  } catch {
    throw Error("The public response was not a valid JSON object within 64 KiB.");
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function requestPublic(
  request: typeof fetch,
  path: "/api/readiness" | "/api/capabilities" | "/api/quote",
  origin: string,
  previewTask?: string,
) {
  let response: Response;
  try {
    response = await request(new URL(path, origin), {
      method: previewTask ? "POST" : "GET",
      ...(previewTask && { body: JSON.stringify({ task: previewTask, network: paymentNetwork }) }),
      headers: { Accept: "application/json", ...(previewTask && { "Content-Type": "application/json" }) },
      credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(previewTask ? 22_000 : 15_000),
    });
  } catch {
    throw Error("Public endpoint was unreachable, timed out, or redirected.");
  }
  if (response.status === 402 || paymentHeaders.some(name => response.headers.has(name))) {
    await response.body?.cancel().catch(() => undefined);
    throw Error("Unexpected x402 payment challenge or receipt.");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw Error("HTTP " + response.status + ".");
  }
  return readPublicJson(response);
}

function recent(value: unknown, seconds: number, now: number) {
  if (typeof value !== "string") return false;
  const age = now - Date.parse(value);
  // The public readiness snapshot can be cached for five seconds.
  return Number.isFinite(age) && age >= -5_000 && age <= (seconds + 5) * 1_000;
}

function onlyTestnet(capability: PublicObject | undefined) {
  return capability?.requiresPayment === true && Array.isArray(capability.networks) &&
    capability.networks.length === 1 && capability.networks[0] === paymentNetwork;
}

function hasCheckoutFields(value: PublicObject) {
  const pending: unknown[] = [value];
  while (pending.length) {
    const next = pending.pop();
    if (Array.isArray(next)) {
      for (const item of next) pending.push(item);
    } else {
      const fields = record(next);
      if (!fields) continue;
      for (const [key, item] of Object.entries(fields)) {
        if (persistentFields.has(key)) return true;
        pending.push(item);
      }
    }
  }
  return false;
}

function positiveHbar(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,12}(?:\.\d{1,8})?$/.test(value) && Number(value) > 0;
}

export async function runReleasePreflight(
  options: Options, request: typeof fetch = fetch, clock = Date.now,
) {
  const origin = validateOrigin(options.origin);
  const pinned = options.commit === undefined ? null : releaseCommit(options.commit);
  if (options.commit !== undefined && !pinned) throw Error("Pass a full 40-character Git commit SHA.");
  const composition = options.flow === "scoutbook-composition";
  const checks: Check[] = [];
  let commit: string | null = pinned;
  let previewEstimateHbar: string | null = null;
  const run = async (name: string, phase: () => Promise<string>) => {
    try {
      checks.push({ name, passed: true, detail: await phase() });
    } catch (error) {
      checks.push({ name, passed: false, detail: error instanceof Error ? error.message : "Public check failed." });
    }
  };

  await run("readiness", async () => {
    const status = await requestPublic(request, "/api/readiness", origin);
    const release = record(status.release);
    if (release?.requiredWorkerProtocol !== workerProtocolVersion || release.checkoutWorkerProtocol !== workerProtocolVersion) {
      throw Error("Web or checkout reports a different worker protocol.");
    }
    const dependencies = record(status.dependencies);
    if (status.databaseReady !== true || dependencies?.database !== "reachable") throw Error("Checkout database is not ready.");
    if (options.phase === "paused" && (status.testnetCheckoutBlocker !== "paused" ||
        record(status.checkoutAvailable)?.testnet !== false)) {
      throw Error("New Testnet checkout is not confirmed paused.");
    }
    if (options.phase === "active" && (status.testnetCheckoutBlocker !== null ||
        record(status.checkoutAvailable)?.testnet !== true)) {
      if (status.testnetCheckoutBlocker === "paused") throw Error("The operator has paused new Testnet checkout.");
      if (dependencies.sellerReserve === "insufficient") throw Error("Testnet seller reserve is below the checkout minimum.");
      if (dependencies.sellerReserve === "unverified") throw Error("Testnet seller reserve could not be verified.");
      if (dependencies.facilitator === "unavailable" || dependencies.facilitator === "invalid_fee_payer") {
        throw Error("Testnet facilitator is not ready.");
      }
      throw Error("Testnet checkout is unavailable.");
    }
    if (options.phase === "active" && (dependencies.sellerReserve !== "sufficient" || dependencies.facilitator !== "ready")) {
      throw Error("Reserve or facilitator readiness was not confirmed.");
    }
    const now = clock();
    if (dependencies.worker !== "ready" || record(status.workerReady)?.testnet !== true ||
        record(status.workerLive)?.testnet !== true ||
        !recent(record(status.workerHeartbeatAt)?.testnet, workerHeartbeatSeconds, now) ||
        !recent(record(status.workerQueueProgressAt)?.testnet, workerQueueProgressSeconds, now)) {
      throw Error("Worker heartbeat or successful queue progress is stale or unavailable.");
    }
    if (!Array.isArray(release.workerProtocols) || release.workerProtocols.length !== 1 ||
        release.workerProtocols[0] !== workerProtocolVersion) {
      throw Error("A fresh worker reports a different or missing worker protocol.");
    }
    commit ??= releaseCommit(release.webSha ?? null);
    if (!matchesCheckoutRelease(status, workerProtocolVersion, commit)) {
      throw Error("Web, checkout, and every accepting worker must report the same full release commit.");
    }
    if (readinessFlags.some(flag => record(status[flag])?.mainnet !== false)) {
      throw Error("Paid checkout is not explicitly disabled on Mainnet.");
    }
    if (composition && options.phase === "active" && (record(status.composedCheckoutAvailable)?.testnet !== true ||
        record(status.rhizoCheckoutAvailable)?.testnet !== true || record(status.scoutbookCheckoutAvailable)?.testnet !== true)) {
      throw Error("Scoutbook-to-Rhizo composition, Scoutbook, or Rhizo checkout is unavailable.");
    }
    return "Web, checkout, and accepting Testnet workers match.";
  });

  await run("capabilities", async () => {
    const catalog = await requestPublic(request, "/api/capabilities", origin);
    if (catalog.network !== paymentNetwork || catalog.currency !== "HBAR" || catalog.quoteEndpoint !== "/api/quote" ||
        !Array.isArray(catalog.capabilities)) throw Error("The public API does not advertise the expected checkout contract.");
    const capability = (id: string) => {
      const matches = (catalog.capabilities as unknown[]).map(record).filter(item => item?.id === id);
      return matches.length === 1 ? matches[0] : undefined;
    };
    const required = composition ? [capability(scoutbookFeed.id), capability(rhizoChat.id)] : [capability(marketSnapshot.id)];
    const composed = record(catalog.paidComposition);
    const expectedCapabilityAvailability = options.phase === "paused" ? "preview_only" : "quote_required";
    const expectedCompositionAvailability = options.phase === "paused" ? "preview_only" : "checkout_ready";
    if (required.some(item => !onlyTestnet(item) || item?.availability !== expectedCapabilityAvailability) ||
        (composition && (!onlyTestnet(composed) || composed?.id !== composedWorkId ||
          composed.availability !== expectedCompositionAvailability || composed.dependentScoutbookOperation !== "summarize" || composed.maximumSteps !== 2))) {
      throw Error("The capability catalog does not advertise checkout for the requested Testnet flow.");
    }
    return "The catalog advertises the selected Testnet checkout.";
  });

  await run("unsigned preview", async () => {
    const preview = await requestPublic(request, "/api/quote", origin, composition ? scoutbookTask : snapshotTask);
    if (hasCheckoutFields(preview)) throw Error("A budgetless preview unexpectedly returned a persistent quote or payment data.");
    const steps = record(preview.work)?.steps;
    const supplierMatches = composition ? preview.supplier === "Scoutbook and Rhizo" &&
      Array.isArray(steps) && steps.length === 2 && steps.every(step => typeof step === "string" && step.trim())
      : preview.supplier === "Oracle7" || preview.supplier === "Vouch";
    if (preview.kind !== "matched" || preview.network !== paymentNetwork || !supplierMatches ||
        preview.capabilityId !== (composition ? composedWorkId : marketSnapshot.id) || !positiveHbar(preview.estimatedTotal)) {
      throw Error("The live estimate does not match the requested flow and advertised suppliers.");
    }
    previewEstimateHbar = preview.estimatedTotal;
    return "Supplier terms produced an estimate without creating an order.";
  });

  return { ready: checks.every(check => check.passed), origin, flow: options.flow,
    commit, commitSource: pinned ? "pinned" : "observed", workerProtocol: workerProtocolVersion,
    previewEstimateHbar, checks, scope: options.phase === "paused"
      ? "Paused intake, release parity, and unsigned price preview. Paid checkout and delivery were not exercised."
      : "Readiness and unsigned price preview. Paid checkout and delivery were not exercised." };
}

async function main() {
  try {
    const report = await runReleasePreflight(parseReleasePreflightArgs(process.argv.slice(2)));
    console.log(JSON.stringify(report, null, 2));
    if (!report.ready) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid release preflight options.");
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
