import { isScoutbookTask, scoutbookFeed } from "../lib/scoutbook-task";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { AccountId, Hbar, PrivateKey, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { isCapabilityNetwork, lookupComposition, marketBrief, marketSnapshot, rhizoChat, type CapabilityNetwork } from "../lib/capabilities";
import { conditionalMarketId, evaluateConditionalDelivery, matchesConditionalPolicy, parseConditionalPolicy,
  readConditionalPolicy, type ConditionalPolicy } from "../lib/conditional-market";
import { mixedLookupsMatch, mixedWorkId } from "../lib/mixed-work";
import { composedWorkId } from "../lib/composed-work";
import { catalogHttpsUrl } from "../lib/catalog-listing";
import { isFreeLookup, mayNeedOrderBudget, requestKind, requestNetworkHint, splitLookupRequest, splitTaskCommands, usesTextSupplier } from "../lib/request-kind";
import { saveOrderReceipt } from "./order-receipt";

const network = "hedera:testnet";
const accountPattern = /^0\.0\.[1-9]\d*$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const orderToken = /^[A-Za-z0-9_-]{43}$/;
const debitReference = /^0\.0\.[1-9]\d*-\d{9,12}-\d{9}$/;
const positiveAtomic = /^[1-9]\d{0,17}$/;
const http = new x402HTTPClient(new x402Client());

type PaymentAttempt = {
  origin: string; quoteId: string; task: string; capability?: string; buyer: string; signature: string; amount: string; conditionalPolicy?: ConditionalPolicy;
};

function tinybars(hbar: string) {
  if (!/^\d{1,6}(\.\d{1,8})?$/.test(hbar)) throw Error("Use a decimal HBAR budget with up to eight fractional digits.");
  const [whole, fraction = ""] = hbar.split(".");
  const value = BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
  if (value === 0n) throw Error("The payment cap must be positive.");
  return value;
}

function ownUrl(value: string, origin: URL) {
  if (!value) throw Error("Missing URL in the public API.");
  const url = new URL(value, origin);
  if (url.origin !== origin.origin || url.username || url.password || url.hash || url.search) {
    throw Error("The public API returned a URL outside this TaskRoute instance.");
  }
  return url;
}

function request(url: URL, options: RequestInit = {}) {
  return fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(25_000) });
}

function post(url: URL, body: object, extra: Record<string, string> = {}) {
  return request(url, {
    method: "POST", headers: { "Content-Type": "application/json", ...extra }, body: JSON.stringify(body),
  });
}

async function result(response: Response, action: string) {
  if (!response.ok) throw Error(action + " failed (HTTP " + response.status + ").");
  return response.json();
}

async function discoverCapabilities(origin: URL) {
  const guide = await request(new URL("/llms.txt", origin));
  if (!guide.ok) throw Error("Could not read /llms.txt.");
  const listedApi = /^\s*-\s+\[Capabilities API\]\(([^()\s]+)\)/m.exec(await guide.text())?.[1];
  if (!listedApi) throw Error("The assistant guide does not list a capability API.");
  const catalog = await result(await request(ownUrl(listedApi, origin)), "Capability discovery");
  if (catalog.network !== network || catalog.currency !== "HBAR" || !Array.isArray(catalog.capabilities)) {
    throw Error("Expected a Hedera testnet capability catalog.");
  }
  return catalog;
}

function listedCapability(catalog: { capabilities: { id: string; availability?: string; requiresPayment: boolean; networks?: string[] }[];
  lookupComposition?: { id: string; requiresPayment: boolean; networks?: string[] };
  paidComposition?: { id: string; requiresPayment: boolean; networks?: string[]; availability?: string };
  mixedComposition?: { id: string; requiresPayment: boolean; networks?: string[]; availability?: string } }, id: string) {
  return catalog.capabilities.find(entry => entry?.id === id) ??
    (id === lookupComposition.id && catalog.lookupComposition?.id === id
      ? { ...catalog.lookupComposition, availability: "free_lookup" }
      : id === composedWorkId && catalog.paidComposition?.id === id ? catalog.paidComposition :
        id === mixedWorkId && catalog.mixedComposition?.id === id ? catalog.mixedComposition : undefined);
}

async function proposePlan(origin: URL, requestedNetwork: CapabilityNetwork, task: string, allowExternal: boolean) {
  const catalog = await discoverCapabilities(origin);
  if (typeof catalog.planEndpoint !== "string") throw Error("This TaskRoute deployment has no assisted planner.");
  const response = await post(ownUrl(catalog.planEndpoint, origin), { task, network: requestedNetwork, allowExternal });
  const reply = await response.json();
  if (reply?.kind === "proposed") {
    const plan = reply.plan;
    const capability = listedCapability(catalog, plan?.capabilityId);
    if (!response.ok || !capability || plan.version !== 1 || plan.network !== requestedNetwork ||
        capability.requiresPayment !== plan.paid || typeof plan.task !== "string" || !plan.task.trim() ||
        !Array.isArray(capability.networks) || !capability.networks.includes(requestedNetwork)) {
      throw Error("The planner returned a workload outside the selected network or catalog.");
    }
  } else if (!["clarify", "unsupported", "unavailable"].includes(reply?.kind) || typeof reply.message !== "string") {
    throw Error("The planning API returned an invalid response.");
  }
  console.log(JSON.stringify(reply, null, 2));
  if (!response.ok) process.exitCode = 1;
}

async function readQuote(response: Response) {
  if (response.ok) return response.json();
  if (response.status === 429 || response.status === 503) {
    const body = await response.json().catch(() => null);
    if (body?.kind === "unavailable" && typeof body.message === "string") throw Error(body.message.replace(/[\x00-\x1f\x7f]/g, " "));
  }
  throw Error("Quote failed (HTTP " + response.status + ").");
}

function checkoutUrl(origin: URL, id: string) {
  if (typeof id !== "string" || !uuid.test(id)) throw Error("Invalid quote or order ID.");
  return new URL("/api/checkout/" + id, origin);
}

function quotedCapability(quoted: { capabilityId?: string; capability?: string }) {
  // Older deployments included a title in place of the stable capability ID.
  return quoted.capabilityId ??
    (typeof quoted.capability === "string" && /^[A-Z0-9]+-USD market snapshot$/.test(quoted.capability) ? marketSnapshot.id
      : quoted.capability === "Rhizo chat" ? rhizoChat.id : undefined);
}

function checkedQuote(origin: URL, quote: { id: string; amount: string; network: string; currency: string;
  expiresAt: string; checkoutPath: string }, cap: bigint) {
  const checkout = checkoutUrl(origin, quote.id);
  const amount = tinybars(quote.amount);
  if (quote.network !== network || quote.currency !== "HBAR" || amount > cap ||
      !(Date.parse(quote.expiresAt) > Date.now()) || ownUrl(quote.checkoutPath, origin).href !== checkout.href) {
    throw Error("Quote is expired, outside the payment cap, or incompatible with testnet checkout.");
  }
  return { checkout, amount };
}

function readSupplierDiscovery(value: unknown, requestedNetwork: CapabilityNetwork) {
  const invalid = () => Error("The supplier shortlist did not match the selected network or its response contract.");
  if (!value || typeof value !== "object") throw invalid();
  const { network, state, partial, steps } = value as Record<string, unknown>;
  if (network !== requestedNetwork || (state !== "available" && state !== "unavailable") ||
      typeof partial !== "boolean" || !Array.isArray(steps) || steps.length > 4) throw invalid();
  const checked = steps.map(step => {
    const { query, offers, listings } = step ?? {};
    if (typeof query !== "string" || !Number.isSafeInteger(offers) || offers < 0 ||
        !Array.isArray(listings) || listings.length > Math.min(offers, 3)) throw invalid();
    return { query, offers, listings: listings.map(listing => {
      const { name, description, price, endpoint, source } = listing ?? {};
      if (typeof name !== "string" || typeof description !== "string" || typeof price !== "string" ||
          typeof endpoint !== "string" || !catalogHttpsUrl(endpoint) || typeof source !== "string") throw invalid();
      return { name, description, endpoint, price, source };
    }) };
  });
  return { network, state, partial, steps: checked };
}

async function checkFreeFormOutcome(origin: URL, selected: CapabilityNetwork, task: string, maxHbar?: string) {
  const cap = maxHbar === undefined ? undefined : tinybars(maxHbar);
  const catalog = await discoverCapabilities(origin);
  const quoted = await readQuote(await post(ownUrl(catalog.quoteEndpoint, origin), {
    task, network: selected, ...(maxHbar !== undefined && { maxPrice: maxHbar, deadline: "hour" }),
  }));
  const message = typeof quoted.message === "string" ? quoted.message : "No payable quote was returned.";
  if ((quoted.network !== undefined && quoted.network !== selected) || (quoted.quote !== undefined && quoted.kind !== "matched")) {
    throw Error("The result did not match the selected network or its response contract.");
  }
  if (quoted.kind === "clarify" || quoted.kind === "unavailable") {
    const supplierDiscovery = quoted.supplierDiscovery === undefined
      ? undefined : readSupplierDiscovery(quoted.supplierDiscovery, selected);
    console.log(JSON.stringify({ kind: quoted.kind, network: selected, checkoutAvailable: false, message,
      alternatives: quoted.alternatives, work: quoted.work, supplierDiscovery,
      requiresTestnetConfirmation: quoted.requiresTestnetConfirmation === true || undefined }, null, 2));
    return;
  }
  const capability = quotedCapability(quoted);
  const supported = capability ? listedCapability(catalog, capability) : undefined;
  const expected = parseConditionalPolicy(task);
  if (!supported?.requiresPayment || !supported.networks?.includes(selected) ||
      (quoted.kind !== "matched" && quoted.kind !== "budget") ||
      ((capability === conditionalMarketId || expected || quoted.conditionalPolicy) &&
        (!expected || capability !== conditionalMarketId || !matchesConditionalPolicy(expected, quoted.conditionalPolicy)))) {
    throw Error("The API did not return a supported quote for this request.");
  }
  if (quoted.quote) {
    if (selected !== network || cap === undefined) throw Error("A payable quote requires a testnet request with a payment cap.");
    checkedQuote(origin, quoted.quote, cap);
    console.log(JSON.stringify({ capability, quote: quoted.quote, freshnessNote: quoted.freshnessNote,
      conditionalPolicy: quoted.conditionalPolicy }, null, 2));
  } else {
    console.log(JSON.stringify({ capability, kind: quoted.kind, checkoutAvailable: false, estimatedTotal: quoted.estimatedTotal,
      supplierPrice: quoted.supplierPrice, buyerCap: quoted.buyerCap, conditionalPolicy: quoted.conditionalPolicy,
      freshnessNote: quoted.freshnessNote, work: quoted.work, alternatives: quoted.alternatives, message }, null, 2));
  }
}

async function readPrivateFile(path: string) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw Error("Could not read the saved payment or order file.");
  }
}

type SubcontractStep = { position: number; status?: string; amount?: string; budget?: string; transaction?: string; provider?: string; label?: string; inputSource?: "prior_text" };

function readSubcontractSteps(input: unknown): SubcontractStep[] | undefined {
  if (!Array.isArray(input)) return undefined;
  return input.filter(step => step?.position === 1 || step?.position === 2).map(step => ({
    position: step.position,
    provider: step.provider === "oracle7" || step.provider === "rhizo" || step.provider === "scoutbook" ? step.provider : undefined,
    label: typeof step.label === "string" && step.label.length <= 160 ? step.label : undefined,
    inputSource: step.inputSource === "prior_text" ? step.inputSource : undefined,
    status: typeof step.status === "string" ? step.status : undefined,
    amount: typeof step.amount === "string" && positiveAtomic.test(step.amount) ? step.amount : undefined,
    budget: typeof step.budget === "string" && positiveAtomic.test(step.budget) ? step.budget : undefined,
    transaction: typeof step.transaction === "string" && debitReference.test(step.transaction) ? step.transaction : undefined,
  }));
}

async function poll(origin: URL, id: string, token: string, expectedCapability?: string,
  expectedPolicy?: ConditionalPolicy | null) {
  if (typeof id !== "string" || !uuid.test(id) || typeof token !== "string" || !orderToken.test(token)) {
    throw Error("Invalid order receipt.");
  }
  const url = new URL("/api/orders/" + id, origin);
  for (let attempt = 0; attempt < 24; attempt++) {
    const order = await result(await request(url, { headers: { Authorization: "Bearer " + token } }), "Order lookup");
    if (order.id !== id) throw Error("Order lookup returned a different ID.");
    if (expectedCapability && order.capabilityId && order.capabilityId !== expectedCapability) {
      throw Error("The order receipt does not match the requested capability.");
    }
    if (order.status === "delivered" && (order.capabilityId === mixedWorkId || expectedCapability === mixedWorkId)) {
      const lookups = order.result?.lookupResults;
      const plan = Array.isArray(lookups) ? lookups.map(item => item?.kind === "exchange-rate" ? { kind: item.kind }
        : { kind: item?.kind, query: item?.query }) : null;
      if (!mixedLookupsMatch(plan, lookups) || typeof order.supplierTransaction !== "string" || !debitReference.test(order.supplierTransaction)) {
        throw Error("The receipt is missing a supported lookup result or the confirmed supplier transaction.");
      }
    }
    const subcontractSteps = readSubcontractSteps(order.subcontractSteps);
    const composed = order.capabilityId === composedWorkId || expectedCapability === composedWorkId;
    if (order.status === "delivered" && (composed || order.capabilityId === marketBrief.id || expectedCapability === marketBrief.id || subcontractSteps)) {
      const complete = subcontractSteps?.filter(step => step.status === "confirmed" && step.transaction &&
        step.amount && step.budget && BigInt(step.amount) <= BigInt(step.budget));
      const first = complete?.find(step => step.position === 1);
      const second = complete?.find(step => step.position === 2);
      const foundScoutbook = first?.provider === "scoutbook" || second?.provider === "scoutbook";
      if (complete?.length !== 2 || subcontractSteps?.length !== 2 || !first || !second ||
          first.transaction === second.transaction ||
          (foundScoutbook && (!composed || (first.provider === "scoutbook" && second.provider === "scoutbook") ||
            (second.inputSource === "prior_text" && (first.provider !== "scoutbook" || second.provider !== "rhizo")))) ||
          (composed && (!first.provider || !second.provider || !first.label || !second.label || first.inputSource !== undefined ||
            (second.inputSource === "prior_text" && (second.provider !== "rhizo" ||
              (first.provider !== "rhizo" && first.provider !== "scoutbook")))))) {
        throw Error("The delivered work is missing distinct confirmed supplier payments.");
      }
    }
    if (order.status === "delivered" && (order.capabilityId === conditionalMarketId || expectedCapability === conditionalMarketId)) {
      const receipt = order.conditionalReceipt;
      if (!expectedPolicy) throw Error("This receipt has no saved buyer threshold. Supply the original request with --expected-condition.");
      if (!matchesConditionalPolicy(expectedPolicy, receipt?.policy)) {
        throw Error("The conditional receipt does not match the buyer's original threshold.");
      }
      const outcome = receipt && evaluateConditionalDelivery(receipt.policy, receipt, receipt.confirmation);
      if (!outcome || receipt.outcome !== outcome.outcome ||
          !["skipped", "purchased"].includes(receipt.spendStatus) ||
          typeof receipt.maximumSupplierTinybars !== "string" || !positiveAtomic.test(receipt.maximumSupplierTinybars) ||
          typeof receipt.actualSupplierTinybars !== "string" || typeof receipt.unusedSupplierTinybars !== "string" ||
          (outcome.outcome === "no-trigger"
            ? receipt.spendStatus !== "skipped" || order.supplierTransaction || receipt.actualSupplierTinybars !== "0"
            : receipt.spendStatus !== "purchased" || typeof order.supplierTransaction !== "string" ||
              !debitReference.test(order.supplierTransaction) || !positiveAtomic.test(receipt.actualSupplierTinybars)) ||
          BigInt(receipt.actualSupplierTinybars) > BigInt(receipt.maximumSupplierTinybars) ||
          receipt.unusedSupplierTinybars !== (BigInt(receipt.maximumSupplierTinybars) - BigInt(receipt.actualSupplierTinybars)).toString()) {
        throw Error("The conditional receipt does not match its confirmed supplier spend and market evidence.");
      }
    }
    if (order.status === "delivered" &&
        (!["text", "svg", "image"].includes(order.result?.kind) || typeof order.result?.content !== "string")) {
      throw Error("The delivered order is missing its result.");
    }
    if (["delivered", "refunded", "needs_review"].includes(order.status)) {
      console.log(JSON.stringify({
        id, status: order.status, capabilityId: order.capabilityId, result: order.result, failure: order.failure,
        amountPaid: order.amountPaid, subcontractSteps, conditionalReceipt: order.conditionalReceipt,
        transaction: order.transaction, supplierTransaction: order.supplierTransaction,
        refundTransaction: order.refundTransaction, amountRefunded: order.amountRefunded,
      }, null, 2));
      if (order.status !== "delivered") process.exitCode = 1;
      return;
    }
    if (attempt < 23) await delay(2500);
  }
  throw Error("Order still pending. Use --receipt with the saved receipt to check again.");
}

async function submit(origin: URL, attempt: PaymentAttempt, paymentFile: string, expectedPolicy: ConditionalPolicy | null) {
  const retry = "Payment was not confirmed. Keep " + paymentFile + " and rerun the same command to reconcile this attempt.";
  const response = await post(checkoutUrl(origin, attempt.quoteId), { accountId: attempt.buyer },
    { "PAYMENT-SIGNATURE": attempt.signature }).catch(() => null);
  if (!response) throw Error(retry);
  const accepted = await response.json().catch(() => null);
  if (!response.ok && [400, 409, 410, 422].includes(response.status) && accepted?.paymentState === "not-submitted") {
    throw Error("The payment was not submitted. Keep " + paymentFile + " for your records and use a new payment file for a fresh quote.");
  }
  if (!response.ok || !accepted) throw Error(retry);
  if (accepted.orderId !== attempt.quoteId || typeof accepted.accessToken !== "string" ||
      !orderToken.test(accepted.accessToken)) throw Error("No valid order access returned. Keep the payment file and reconcile this attempt.");
  console.log("Saved private order receipt: " + await saveOrderReceipt(accepted.orderId, accepted.accessToken, origin.origin, expectedPolicy ?? undefined));
  await poll(origin, accepted.orderId, accepted.accessToken, attempt.capability, expectedPolicy);
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    url: { type: "string" }, capability: { type: "string" }, network: { type: "string" },
    "max-hbar": { type: "string" }, challenge: { type: "boolean" }, pay: { type: "boolean" },
    plan: { type: "boolean" }, "allow-external-planning": { type: "boolean" },
    "payment-file": { type: "string" }, receipt: { type: "string" }, "expected-condition": { type: "string" },
  } });
  const origin = new URL(values.url ?? "http://127.0.0.1:3000");
  if (origin.href !== origin.origin + "/" || origin.username || origin.password ||
      (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["127.0.0.1", "localhost"].includes(origin.hostname)))) {
    throw Error("Use an HTTPS origin or an HTTP loopback origin.");
  }
  const selectedNetwork = values.network ?? network;
  if (!isCapabilityNetwork(selectedNetwork)) throw Error("Choose hedera:testnet or hedera:mainnet.");
  let requestedNetwork: CapabilityNetwork = selectedNetwork;
  if (values["allow-external-planning"] && !values.plan) throw Error("Use --allow-external-planning only with --plan.");
  if (values.plan) {
    if (values.pay || values.challenge || values.receipt || values["payment-file"] ||
        values["expected-condition"] || values["max-hbar"]) {
      throw Error("Review the plan before running a separate quote or checkout command.");
    }
    const task = positionals.join(" ").trim();
    if (!task) throw Error("Provide the task to plan.");
    return proposePlan(origin, requestedNetwork, task, values["allow-external-planning"] === true);
  }
  if (values.receipt) {
    if (requestedNetwork !== network) throw Error("Order receipts use Hedera testnet.");
    if (values.pay || values.challenge || positionals.length) throw Error("Use --receipt by itself to resume read-only polling.");
    const receipt = await readPrivateFile(values.receipt);
    if (receipt?.version !== 1 || receipt.network !== network) throw Error("A valid Hedera testnet order receipt is required.");
    const local = ["127.0.0.1", "localhost"].includes(origin.hostname);
    if (receipt.origin === undefined ? !local : receipt.origin !== origin.origin) {
      throw Error("Use the original TaskRoute origin recorded in this private receipt.");
    }
    const storedPolicy = readConditionalPolicy(receipt.conditionalPolicy);
    const originalRequest = values["expected-condition"];
    const suppliedPolicy = originalRequest === undefined ? null : parseConditionalPolicy(originalRequest);
    if ((receipt.conditionalPolicy !== undefined && !storedPolicy) || (originalRequest !== undefined && !suppliedPolicy)) {
      throw Error("Use a valid original conditional request.");
    }
    if (storedPolicy && suppliedPolicy && !matchesConditionalPolicy(storedPolicy, suppliedPolicy)) {
      throw Error("The original request does not match the threshold saved in this receipt.");
    }
    const policy = storedPolicy ?? suppliedPolicy;
    await poll(origin, receipt.orderId, receipt.accessToken, policy ? conditionalMarketId : undefined, policy);
    return;
  }
  if (values["expected-condition"] !== undefined) throw Error("Use --expected-condition with --receipt.");
  const task = positionals.join(" ");
  const lookups = splitLookupRequest(task);
  const independent = splitTaskCommands(task);
  const composed = independent?.length === 2 && independent.every(step => step.kind === "order") &&
    independent.some(step => mayNeedOrderBudget(step.command));
  const mixed = lookups?.filter(step => !isFreeLookup(step.kind));
  const composition = lookups?.every(step => isFreeLookup(step.kind)) ? lookupComposition.id
    : mixed?.length === 1 && mayNeedOrderBudget(mixed[0].command) ? mixedWorkId : composed ? composedWorkId : undefined;
  if (!task.trim()) throw Error("Provide a quoted task string.");
  const inferredReadOnly = values.capability === undefined && !values.pay && !values.challenge && !values["payment-file"];
  const inferredKind = inferredReadOnly && !composition ? requestKind(task) : undefined;
  const freeCapability = inferredKind === "catalog" ? "x402-directory" : inferredKind === "exchange-rate" ? "network-exchange-rate" : undefined;
  if (inferredReadOnly && values.network === undefined) {
    const namedNetwork = requestNetworkHint(task);
    if (namedNetwork === "both") throw Error("Choose one Hedera network per request.");
    requestedNetwork = namedNetwork ?? network;
  }
  if (inferredReadOnly && composition && composition !== lookupComposition.id && values["max-hbar"] === undefined) {
    return checkFreeFormOutcome(origin, requestedNetwork, task);
  }
  const scoutbookCapability = isScoutbookTask(task) ? scoutbookFeed.id : undefined;
  if (inferredReadOnly && !composition && !freeCapability && (!values["max-hbar"] || requestedNetwork !== network ||
      !mayNeedOrderBudget(task) || usesTextSupplier(task) || parseConditionalPolicy(task))) {
    return checkFreeFormOutcome(origin, requestedNetwork, task, values["max-hbar"]);
  }
  const capability = values.capability ?? composition ?? freeCapability ?? scoutbookCapability ?? marketSnapshot.id;
  const free = capability === "x402-directory" || capability === "network-exchange-rate" || capability === lookupComposition.id;
  const expectedPolicy = capability === conditionalMarketId ? parseConditionalPolicy(task) : null;
  if (free && (values.pay || values.challenge || values["payment-file"])) {
    throw Error("Free discovery does not use --pay, --challenge, or --payment-file.");
  }
  if (!free && requestedNetwork !== network) throw Error("Paid checkout uses Hedera testnet.");
  if (!free && !values["max-hbar"]) throw Error("Paid requests require --max-hbar.");
  const cap = free ? 0n : tinybars(values["max-hbar"]!);
  const buyer = process.env.HEDERA_BUYER_ACCOUNT_ID ?? "";
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID ?? "";
  const feePayer = process.env.HEDERA_X402_FEE_PAYER_ACCOUNT_ID ?? "";
  const paymentFile = values["payment-file"];
  if (values.pay && (!paymentFile || ![buyer, seller, feePayer].every(account => accountPattern.test(account)) ||
      new Set([buyer, seller, feePayer]).size !== 3)) {
    throw Error("--pay requires a private --payment-file and separate buyer, pinned seller, and pinned fee payer accounts.");
  }
  if (values.pay && paymentFile) {
    const saved = await readPrivateFile(paymentFile);
    if (saved !== null) {
      if (saved.origin !== origin.origin || saved.task !== task || (saved.capability ?? marketSnapshot.id) !== capability ||
          saved.buyer !== buyer ||
          saved.seller !== seller || saved.feePayer !== feePayer ||
          typeof saved.amount !== "string" || !/^[1-9]\d{0,13}$/.test(saved.amount) || BigInt(saved.amount) > cap ||
          typeof saved.signature !== "string" || !/^[A-Za-z0-9+/]{1,12000}={0,2}$/.test(saved.signature) ||
          (capability === conditionalMarketId && (!expectedPolicy || (saved.conditionalPolicy !== undefined &&
            !matchesConditionalPolicy(expectedPolicy, saved.conditionalPolicy))))) {
        throw Error("Saved attempt does not match this origin, task, wallet, accounts or spend cap.");
      }
      console.log("Resuming the saved payment attempt.");
      await submit(origin, saved, paymentFile, expectedPolicy);
      return;
    }
  }

  const catalog = await discoverCapabilities(origin);
  const supported = listedCapability(catalog, capability);
  if (!supported || (Array.isArray(supported.networks) && !supported.networks.includes(requestedNetwork))) {
    throw Error("Requested capability is unavailable on the selected network.");
  }
  const scoutbookMixed = capability === mixedWorkId && mixed?.length === 1 && isScoutbookTask(mixed[0].command);
  const scoutbookWithMarket = capability === composedWorkId && independent?.length === 2 &&
    independent.some(step => isScoutbookTask(step.command)) && independent.every(step =>
      isScoutbookTask(step.command) || (!step.dependent && mayNeedOrderBudget(step.command) && !usesTextSupplier(step.command) &&
        !/^(?:summari[sz]e|translate)\b/i.test(step.command)));
  const specializedReady = scoutbookWithMarket && catalog.paidComposition?.scoutbookMarketAvailability === "checkout_ready";
  const isPreviewOnly = scoutbookMixed ? catalog.mixedComposition?.scoutbookAvailability !== "checkout_ready"
    : supported.availability === "preview_only" && !specializedReady;
  if (isPreviewOnly && (values.pay || values.challenge)) {
    throw Error("This capability is preview only. Request an estimate without --pay or --challenge.");
  }
  const quoted = await readQuote(await post(ownUrl(catalog.quoteEndpoint, origin), free
    ? { task, network: requestedNetwork }
    : { task, network: requestedNetwork, maxPrice: values["max-hbar"], deadline: "hour" }));
  if (quoted.kind === "clarify" && !values.pay && !values.challenge) {
    console.log(JSON.stringify({ kind: "clarify", message: quoted.message, alternatives: quoted.alternatives ?? [] }, null, 2));
    return;
  }
  if (free) {
    if (capability === lookupComposition.id) {
      if (quoted.kind !== "combined" || quoted.network !== requestedNetwork || quoted.quote !== undefined ||
          typeof quoted.complete !== "boolean" || !Array.isArray(quoted.results) || !lookups ||
          quoted.results.length !== lookups.length || !quoted.results.every(({ task, result }: {
            task: string; result: { kind: string; network?: string; quote?: unknown };
          }, index: number) => task === lookups[index].task && result && result.quote === undefined &&
            (result.kind === "unavailable" ? !quoted.complete : result.network === requestedNetwork &&
              (lookups[index].kind === "catalog" ? ["catalog", "catalog-search"].includes(result.kind) : result.kind === lookups[index].kind)))) {
        throw Error("The API did not return the requested combined results.");
      }
      console.log(JSON.stringify({ ...quoted, capability }, null, 2));
      if (!quoted.complete) process.exitCode = 1;
      return;
    }
    const valid = capability === "network-exchange-rate"
      ? quoted.kind === "exchange-rate" && typeof quoted.usdPerHbar === "string" &&
        typeof quoted.source === "string" && Date.parse(quoted.expiresAt) > Date.now()
      : (quoted.kind === "catalog" && typeof quoted.csv === "string") ||
        (quoted.kind === "catalog-search" && Array.isArray(quoted.listings));
    if (!valid || quoted.network !== requestedNetwork || quoted.quote !== undefined) {
      throw Error("The API did not return the requested free result.");
    }
    console.log(JSON.stringify({ ...quoted, capability }, null, 2));
    return;
  }
  const quote = quoted.quote;
  const message = typeof quoted.message === "string" ? quoted.message : "No payable quote was returned.";
  if (quoted.kind !== "matched" && quoted.kind !== "budget") throw Error(message);
  if (quotedCapability(quoted) !== capability) throw Error("The quote does not match the requested capability.");
  if (capability === conditionalMarketId && (!expectedPolicy || !matchesConditionalPolicy(expectedPolicy, quoted.conditionalPolicy))) {
    throw Error("The quote does not match the buyer's original threshold.");
  }
  if (!quote || quoted.kind === "budget") {
    if (values.pay || values.challenge) throw Error("Checkout unavailable. " + message);
    console.log(JSON.stringify({ capability, kind: quoted.kind, checkoutAvailable: false, estimatedTotal: quoted.estimatedTotal,
      supplierPrice: quoted.supplierPrice, buyerCap: quoted.buyerCap, freshnessNote: quoted.freshnessNote, conditionalPolicy: quoted.conditionalPolicy, work: quoted.work, alternatives: quoted.alternatives, message }, null, 2));
    return;
  }
  const { checkout, amount } = checkedQuote(origin, quote, cap);
  console.log(JSON.stringify({ capability, quote, freshnessNote: quoted.freshnessNote, conditionalPolicy: quoted.conditionalPolicy }, null, 2));
  if (!values.pay && !values.challenge) return;
  if (!accountPattern.test(buyer)) throw Error("Set HEDERA_BUYER_ACCOUNT_ID to request a testnet challenge.");
  const challenge = await post(checkout, { accountId: buyer });
  if (challenge.status !== 402) throw Error("An unused quote must return HTTP 402.");
  const required = http.getPaymentRequiredResponse(name => challenge.headers.get(name));
  const terms = required.accepts?.[0];
  if (required.x402Version !== 2 || required.resource?.url !== checkout.href || required.accepts?.length !== 1 ||
      terms?.scheme !== "exact" || terms.network !== network || terms.asset !== "0.0.0" ||
      terms.amount !== amount.toString() || terms.maxTimeoutSeconds !== 120 ||
      terms.extra?.assetTransferMethod !== "cryptoTransfer" || !accountPattern.test(terms.payTo) ||
      typeof terms.extra.feePayer !== "string" || !accountPattern.test(terms.extra.feePayer) ||
      new Set([buyer, terms.payTo, terms.extra.feePayer]).size !== 3) {
    throw Error("The x402 challenge does not match the quote.");
  }
  if (!values.pay || !paymentFile) {
    console.log("Verified the unsigned Hedera x402 challenge.");
    return;
  }
  if (terms.payTo !== seller || terms.extra.feePayer !== feePayer) throw Error("Hedera checkout accounts changed.");
  const credential = process.env.HEDERA_BUYER_PRIVATE_KEY;
  if (!credential) throw Error("Set HEDERA_BUYER_PRIVATE_KEY in a private local environment file.");
  let key: PrivateKey;
  try { key = PrivateKey.fromStringDer(credential); } catch { throw Error("The testnet buyer key is not a valid DER key."); }
  const tx = new TransferTransaction()
    .setTransactionId(TransactionId.generate(AccountId.fromString(feePayer)))
    .setNodeAccountIds([AccountId.fromString("0.0.3")])
    .setTransactionValidDuration(120)
    .setTransactionMemo("taskroute:" + quote.id)
    .setRegenerateTransactionId(false)
    .addHbarTransfer(buyer, Hbar.fromTinybars((-amount).toString()))
    .addHbarTransfer(seller, Hbar.fromTinybars(amount.toString()))
    .freeze();
  await tx.sign(key);
  const headers = http.encodePaymentSignatureHeader({
    x402Version: 2, resource: required.resource, accepted: terms,
    payload: { transaction: Buffer.from(tx.toBytes()).toString("base64") },
  });
  const signature = new Headers(headers).get("PAYMENT-SIGNATURE");
  if (!signature) throw Error("The SDK did not produce a payment signature.");
  const attempt = { origin: origin.origin, quoteId: quote.id, task, capability, buyer, seller, feePayer, signature,
    amount: amount.toString(), conditionalPolicy: expectedPolicy ?? undefined };
  await mkdir(dirname(paymentFile), { recursive: true, mode: 0o700 });
  await writeFile(paymentFile, JSON.stringify(attempt) + "\n", { flag: "wx", mode: 0o600 });
  await submit(origin, attempt, paymentFile, expectedPolicy);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "TaskRoute agent request failed.");
  process.exitCode = 1;
});
