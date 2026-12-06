import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { AccountId, Hbar, PrivateKey, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { isCapabilityNetwork, marketBrief, marketSnapshot, rhizoChat } from "../lib/capabilities";
import { conditionalMarketId, evaluateConditionalDelivery, matchesConditionalPolicy, parseConditionalPolicy,
  readConditionalPolicy, type ConditionalPolicy } from "../lib/conditional-market";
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

function checkoutUrl(origin: URL, id: string) {
  if (typeof id !== "string" || !uuid.test(id)) throw Error("Invalid quote or order ID.");
  return new URL("/api/checkout/" + id, origin);
}

async function readPrivateFile(path: string) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw Error("Could not read the saved payment or order file.");
  }
}

type SubcontractStep = { position: number; status?: string; amount?: string; budget?: string; transaction?: string };

function readSubcontractSteps(input: unknown): SubcontractStep[] | undefined {
  if (!Array.isArray(input)) return undefined;
  return input.filter(step => step?.position === 1 || step?.position === 2).map(step => ({
    position: step.position,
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
    const subcontractSteps = readSubcontractSteps(order.subcontractSteps);
    if (order.status === "delivered" && (order.capabilityId === marketBrief.id || expectedCapability === marketBrief.id || subcontractSteps)) {
      const complete = subcontractSteps?.filter(step => step.status === "confirmed" && step.transaction &&
        step.amount && step.budget && BigInt(step.amount) <= BigInt(step.budget));
      if (complete?.length !== 2 || subcontractSteps?.length !== 2 ||
          new Set(complete.map(step => step.position)).size !== 2 || new Set(complete.map(step => step.transaction)).size !== 2) {
        throw Error("The delivered market brief is missing distinct confirmed supplier payments.");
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
    url: { type: "string" }, capability: { type: "string", default: "market-snapshot" }, network: { type: "string" },
    "max-hbar": { type: "string" }, challenge: { type: "boolean" }, pay: { type: "boolean" },
    "payment-file": { type: "string" }, receipt: { type: "string" }, "expected-condition": { type: "string" },
  } });
  const origin = new URL(values.url ?? "http://127.0.0.1:3000");
  if (origin.href !== origin.origin + "/" || origin.username || origin.password ||
      (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["127.0.0.1", "localhost"].includes(origin.hostname)))) {
    throw Error("Use an HTTPS origin or an HTTP loopback origin.");
  }
  const requestedNetwork = values.network ?? network;
  if (!isCapabilityNetwork(requestedNetwork)) throw Error("Choose hedera:testnet or hedera:mainnet.");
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
  const capability = values.capability;
  const free = capability === "x402-directory" || capability === "network-exchange-rate";
  if (!task) throw Error("Provide a quoted task string.");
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

  const guide = await request(new URL("/llms.txt", origin));
  if (!guide.ok) throw Error("Could not read /llms.txt.");
  const listedApi = /^\s*-\s+\[Capabilities API\]\(([^()\s]+)\)/m.exec(await guide.text())?.[1];
  if (!listedApi) throw Error("The assistant guide does not list a capability API.");
  const catalog = await result(await request(ownUrl(listedApi, origin)), "Capability discovery");
  if (catalog.network !== network || catalog.currency !== "HBAR" || !Array.isArray(catalog.capabilities)) {
    throw Error("Expected a Hedera testnet capability catalog.");
  }
  const supported = catalog.capabilities.find((entry: { id?: string } | null) => entry?.id === capability);
  if (!supported || (Array.isArray(supported.networks) && !supported.networks.includes(requestedNetwork))) {
    throw Error("Requested capability is unavailable on the selected network.");
  }
  const quoted = await result(await post(ownUrl(catalog.quoteEndpoint, origin), free
    ? { task, network: requestedNetwork }
    : { task, network: requestedNetwork, maxPrice: values["max-hbar"], deadline: "hour" }), "Quote");
  if (quoted.kind === "clarify" && !values.pay && !values.challenge) {
    console.log(JSON.stringify({ kind: "clarify", message: quoted.message, alternatives: quoted.alternatives ?? [] }, null, 2));
    return;
  }
  if (free) {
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
  // Older deployments used these titles before the quote contract carried a stable capability ID.
  const returnedCapability = quoted.capabilityId ??
    (typeof quoted.capability === "string" && /^[A-Z0-9]+-USD market snapshot$/.test(quoted.capability) ? marketSnapshot.id
      : quoted.capability === "Rhizo chat" ? rhizoChat.id : undefined);
  if (returnedCapability !== capability) throw Error("The quote does not match the requested capability.");
  if (capability === conditionalMarketId && (!expectedPolicy || !matchesConditionalPolicy(expectedPolicy, quoted.conditionalPolicy))) {
    throw Error("The quote does not match the buyer's original threshold.");
  }
  if (!quote || quoted.kind === "budget") {
    if (values.pay || values.challenge) throw Error("Checkout unavailable. " + message);
    console.log(JSON.stringify({ capability, kind: quoted.kind, checkoutAvailable: false, estimatedTotal: quoted.estimatedTotal,
      supplierPrice: quoted.supplierPrice, buyerCap: quoted.buyerCap, freshnessNote: quoted.freshnessNote, conditionalPolicy: quoted.conditionalPolicy, work: quoted.work, alternatives: quoted.alternatives, message }, null, 2));
    return;
  }
  const checkout = checkoutUrl(origin, quote.id);
  const amount = tinybars(quote.amount);
  if (quote.network !== network || quote.currency !== "HBAR" || amount > cap ||
      !(Date.parse(quote.expiresAt) > Date.now()) || ownUrl(quote.checkoutPath, origin).href !== checkout.href) {
    throw Error("Quote is expired, outside the payment cap, or incompatible with testnet checkout.");
  }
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
