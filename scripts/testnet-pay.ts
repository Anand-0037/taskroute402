import { saveOrderReceipt } from "./order-receipt";
import { setTimeout as delay } from "node:timers/promises";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { AccountId, Hbar, PrivateKey, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";

async function main() {
  const origin = new URL(process.env.TASKROUTE_TEST_ORIGIN ?? "http://127.0.0.1:4317");
  if (origin.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(origin.hostname)) throw Error("Use a loopback origin for this test.");
  const account = process.env.HEDERA_BUYER_ACCOUNT_ID;
  const key = process.env.HEDERA_BUYER_PRIVATE_KEY;
  if (!account || !/^0\.0\.[1-9]\d*$/.test(account) || !key) throw Error("Configure a funded testnet buyer in the ignored local environment.");
  const task = process.argv.slice(2).filter((value) => !value.startsWith("--")).join(" ") || "Get a fresh HBAR-USD price with the source and timestamp";
  const json = { "Content-Type": "application/json" };
  const quoteResponse = await fetch(new URL("/api/quote", origin), {
    method: "POST", headers: json, body: JSON.stringify({ task, maxPrice: "0.02", deadline: "hour" }),
    signal: AbortSignal.timeout(18000),
  });
  const quoteResult = await quoteResponse.json();
  if (!quoteResponse.ok || !quoteResult.quote) throw Error(quoteResult.message ?? "No usable testnet quote.");
  const url = new URL(quoteResult.quote.checkoutPath, origin);
  if (url.origin !== origin.origin || !url.pathname.startsWith("/api/checkout/") || quoteResult.quote.network !== "hedera:testnet") {
    throw Error("Invalid testnet checkout URL.");
  }

  const client = new x402HTTPClient(new x402Client());
  const request = { method: "POST", headers: json, body: JSON.stringify({ accountId: account }), redirect: "error" as const };
  const auth = await fetch(url, { ...request, signal: AbortSignal.timeout(12000) });
  if (auth.status !== 402) throw Error("Expected HTTP 402 before signing.");
  const required = client.getPaymentRequiredResponse((name) => auth.headers.get(name));
  const proposed = required.accepts[0];
  if (required.resource?.url !== url.href || required.accepts.length !== 1 || proposed?.network !== "hedera:testnet" ||
      proposed.asset !== "0.0.0" || proposed.amount !== "2000000") throw Error("Checkout changed before signing.");

  const feePayer = proposed.extra?.feePayer;
  if (typeof feePayer !== "string" || !/^0\.0\.[1-9]\d*$/.test(feePayer) ||
      typeof proposed.payTo !== "string" || !/^0\.0\.[1-9]\d*$/.test(proposed.payTo)) throw Error("Invalid Hedera checkout accounts.");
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
  if (process.argv.includes("--check-replay")) {
    const replay = await fetch(url, { ...request, headers: { ...json, ...client.encodePaymentSignatureHeader(payment) },
      signal: AbortSignal.timeout(15000) });
    const replayed = await replay.json();
    if (!replay.ok || replayed.orderId !== accepted.orderId || replayed.accessToken !== accepted.accessToken) {
      throw Error("The same signed payment did not resolve to the existing order.");
    }
    console.log("Exact signed payment replay returned the same order.");
  }
  if (process.argv.includes("--pay-only")) return;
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
