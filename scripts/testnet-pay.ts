import { saveOrderReceipt } from "./order-receipt";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { AccountId, Hbar, PrivateKey, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "max-hbar": { type: "string" }, "check-replay": { type: "boolean" }, "pay-only": { type: "boolean" } },
  });
  const maximum = values["max-hbar"];
  if (!maximum || !/^\d{1,6}(?:\.\d{1,8})?$/.test(maximum) || Hbar.fromString(maximum).toTinybars().lessThanOrEqual(0)) {
    throw Error("Pass an explicitly authorized positive --max-hbar cap before running this paid test.");
  }
  const origin = new URL(process.env.TASKROUTE_TEST_ORIGIN ?? "http://127.0.0.1:4317");
  if (origin.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(origin.hostname)) throw Error("Use a loopback origin for this test.");
  const account = process.env.HEDERA_BUYER_ACCOUNT_ID;
  const key = process.env.HEDERA_BUYER_PRIVATE_KEY;
  if (!account || !/^0\.0\.[1-9]\d*$/.test(account) || !key) throw Error("Configure a funded testnet buyer in the ignored local environment.");
  const task = positionals.join(" ") || "Get a fresh HBAR-USD price with the source and timestamp";
  const json = { "Content-Type": "application/json" };
  const quoteResponse = await fetch(new URL("/api/quote", origin), {
    method: "POST", headers: json, body: JSON.stringify({ task, maxPrice: maximum, deadline: "hour" }),
    redirect: "error", signal: AbortSignal.timeout(18000),
  });
  const quoteResult = await quoteResponse.json();
  if (!quoteResponse.ok || !quoteResult.quote) throw Error(quoteResult.message ?? "No usable testnet quote.");
  const { quote } = quoteResult;
  if (typeof quote.id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(quote.id) ||
      quote.currency !== "HBAR" || quote.network !== "hedera:testnet" || !(Date.parse(quote.expiresAt) > Date.now()) ||
      typeof quote.amount !== "string" || !/^\d{1,6}(?:\.\d{1,8})?$/.test(quote.amount) ||
      Hbar.fromString(quote.amount).toTinybars().lessThanOrEqual(0) ||
      Hbar.fromString(quote.amount).toTinybars().greaterThan(Hbar.fromString(maximum).toTinybars())) {
    throw Error("Invalid, expired or over-budget testnet quote.");
  }
  const url = new URL(quote.checkoutPath, origin);
  if (url.href !== new URL("/api/checkout/" + quote.id, origin).href) throw Error("Invalid testnet checkout URL.");

  const client = new x402HTTPClient(new x402Client());
  const request = { method: "POST", headers: json, body: JSON.stringify({ accountId: account }), redirect: "error" as const };
  const auth = await fetch(url, { ...request, signal: AbortSignal.timeout(12000) });
  if (auth.status !== 402) throw Error("Expected HTTP 402 before signing.");
  const required = client.getPaymentRequiredResponse((name) => auth.headers.get(name));
  const proposed = required.accepts[0];
  if (required.resource?.url !== url.href || required.accepts.length !== 1 || proposed?.network !== "hedera:testnet" ||
      proposed.scheme !== "exact" || proposed.asset !== "0.0.0" || proposed.maxTimeoutSeconds !== 120 ||
      proposed.extra?.assetTransferMethod !== "cryptoTransfer" ||
      proposed.amount !== Hbar.fromString(quote.amount).toTinybars().toString()) throw Error("Checkout changed before signing.");

  const feePayer = proposed.extra?.feePayer;
  if (typeof feePayer !== "string" || !/^0\.0\.[1-9]\d*$/.test(feePayer) ||
      typeof proposed.payTo !== "string" || !/^0\.0\.[1-9]\d*$/.test(proposed.payTo) ||
      new Set([account, feePayer, proposed.payTo]).size !== 3 ||
      proposed.payTo !== process.env.HEDERA_SELLER_ACCOUNT_ID) throw Error("Invalid Hedera checkout accounts.");
  const transfer = new TransferTransaction()
    .setTransactionId(TransactionId.generate(AccountId.fromString(feePayer)))
    .setNodeAccountIds([AccountId.fromString("0.0.3")])
    .setTransactionValidDuration(120)
    .setTransactionMemo("taskroute:" + quoteResult.quote.id)
    .setRegenerateTransactionId(false)
    .addHbarTransfer(account, Hbar.fromTinybars("-" + proposed.amount))
    .addHbarTransfer(proposed.payTo, Hbar.fromTinybars(proposed.amount))
    .freeze();
  await transfer.sign(PrivateKey.fromStringDer(key));
  const payment = {
    x402Version: 2, resource: required.resource, accepted: proposed,
    payload: { transaction: Buffer.from(transfer.toBytes()).toString("base64") },
  };
  const settled = await fetch(url, { ...request, headers: { ...json, ...client.encodePaymentSignatureHeader(payment) },
    signal: AbortSignal.timeout(25000) });
  const accepted = await settled.json();
  if (!settled.ok || !accepted.orderId || !accepted.accessToken) throw Error(accepted.message ?? "Payment was not accepted.");
  console.log("Testnet order " + accepted.orderId + " " + accepted.status);
  console.log("Private order receipt: " + await saveOrderReceipt(accepted.orderId, accepted.accessToken));
  if (values["check-replay"]) {
    const replay = await fetch(url, { ...request, headers: { ...json, ...client.encodePaymentSignatureHeader(payment) },
      signal: AbortSignal.timeout(15000) });
    const replayed = await replay.json();
    if (!replay.ok || replayed.orderId !== accepted.orderId || replayed.accessToken !== accepted.accessToken) {
      throw Error("The same signed payment did not resolve to the existing order.");
    }
    console.log("Exact signed payment replay returned the same order.");
  }
  if (values["pay-only"]) return;
  for (let attempt = 0; attempt < 24; attempt++) {
    const response = await fetch(new URL("/api/orders/" + accepted.orderId, origin), {
      headers: { Authorization: "Bearer " + accepted.accessToken }, signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw Error("Could not verify the testnet order.");
    const order = await response.json();
    if (["delivered", "needs_review", "refunded"].includes(order.status)) {
      console.log(JSON.stringify(order, null, 2));
      if (order.status !== "delivered") process.exitCode = 1;
      return;
    }
    await delay(2500);
  }
  throw Error("The payment or delivery is pending. Reconcile this order before starting another payment.");
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The testnet checkout failed.");
  process.exitCode = 1;
});
