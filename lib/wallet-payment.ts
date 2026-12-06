"use client";

import type { ConditionalPolicy } from "./conditional-market";
import { requestTestnetSignature, testnet } from "./wallet-session";

export type FixedQuote = {
  id: string;
  amount: string;
  currency: "HBAR";
  expiresAt: string;
  deliveryDeadline: string;
  network: typeof testnet;
  checkoutPath: string;
  conditionalPolicy?: ConditionalPolicy;
};

type PaymentRequirement = {
  scheme: "exact";
  network: typeof testnet;
  asset: "0.0.0";
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { feePayer: string; assetTransferMethod?: string };
};

const accountPattern = /^0\.0\.\d+$/;

function decode(encoded: string) {
  return Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
}

function encode(bytes: Uint8Array) {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
}

export function tinybars(amount: string) {
  if (!/^\d{1,9}(\.\d{1,8})?$/.test(amount)) throw new Error("Invalid quote amount.");
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
}

export function endpointFor(quote: FixedQuote) {
  if (quote.network !== testnet || quote.currency !== "HBAR") throw new Error("This app only accepts Hedera testnet HBAR.");
  if (!Number.isFinite(Date.parse(quote.expiresAt)) || Date.parse(quote.expiresAt) <= Date.now()) {
    throw new Error("This quote expired. Check services again.");
  }

  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(quote.id)) throw new Error("The quote ID is invalid.");
  const endpoint = new URL(quote.checkoutPath, window.location.origin);
  if (endpoint.origin !== window.location.origin || endpoint.pathname !== "/api/checkout/" + encodeURIComponent(quote.id) || endpoint.search || endpoint.hash) {
    throw new Error("The quote does not point to TaskRoute checkout.");
  }
  return endpoint;
}

function readChallenge(response: Response, endpoint: URL, quote: FixedQuote, accountId: string) {
  const required = response.headers.get("payment-required");
  if (!required || response.status !== 402) throw new Error("Checkout did not return a payment request.");
  const challenge = JSON.parse(new TextDecoder().decode(decode(required)));
  if (challenge?.x402Version !== 2 || !Array.isArray(challenge.accepts) || typeof challenge?.resource?.url !== "string") {
    throw new Error("Checkout returned an invalid x402 payment request.");
  }
  if (new URL(challenge.resource.url, endpoint).href !== endpoint.href) {
    throw new Error("This payment request applies to a different resource.");
  }

  const expectedAmount = tinybars(quote.amount);
  if (expectedAmount <= 0n) throw new Error("Invalid quote amount.");
  const accepted: PaymentRequirement | undefined = challenge.accepts.find((option: Partial<PaymentRequirement> | null) =>
    option?.scheme === "exact" && option.network === testnet && option.asset === "0.0.0" &&
    option.amount === expectedAmount.toString() && Number.isInteger(option.maxTimeoutSeconds) &&
    (option.maxTimeoutSeconds ?? 0) > 0 && typeof option.payTo === "string" &&
    accountPattern.test(option.payTo) && option.payTo !== accountId &&
    typeof option.extra?.feePayer === "string" && accountPattern.test(option.extra.feePayer) &&
    option.extra.feePayer !== accountId,
  );
  if (!accepted) throw new Error("The requested amount or network no longer matches your quote.");
  return { resource: challenge.resource, accepted, extensions: challenge.extensions };
}

export async function signCheckout(quote: FixedQuote, accountId: string) {
  if (!accountPattern.test(accountId)) throw new Error("Connect your Hedera testnet wallet.");
  const endpoint = endpointFor(quote);
  const body = JSON.stringify({ accountId });
  const response = await fetch(endpoint.pathname + endpoint.search, {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(12000),
    headers: { "Content-Type": "application/json" },
    body,
  });
  const challenge = readChallenge(response, endpoint, quote, accountId);
  const [{ AccountId, Hbar, TransactionId, TransferTransaction }, { proto }] = await Promise.all([
    import("@hiero-ledger/sdk"),
    import("@hiero-ledger/proto"),
  ]);

  const amount = BigInt(challenge.accepted.amount);
  const transaction = new TransferTransaction()
    .addHbarTransfer(AccountId.fromString(accountId), Hbar.fromTinybars((-amount).toString()))
    .addHbarTransfer(AccountId.fromString(challenge.accepted.payTo), Hbar.fromTinybars(amount.toString()))
    .setTransactionMemo("taskroute:" + quote.id)
    .setTransactionId(TransactionId.generate(AccountId.fromString(challenge.accepted.extra.feePayer)))
    // HIP-820 signs a single node-specific TransactionBody. Do not reuse that signature for other nodes.
    .setNodeAccountIds([AccountId.fromString("0.0.3")])
    .freeze();

  const list = proto.TransactionList.decode(transaction.toBytes());
  const item = list.transactionList[0];
  if (list.transactionList.length !== 1 || !item?.signedTransactionBytes?.length) {
    throw new Error("Could not prepare a single-node payment.");
  }
  const signed = proto.SignedTransaction.decode(item.signedTransactionBytes);
  if (!signed.bodyBytes?.length) throw new Error("Missing wallet transaction body.");
  const signature = await requestTestnetSignature(accountId, encode(signed.bodyBytes));
  const signatureMap = proto.SignatureMap.decode(decode(signature));
  if (!signatureMap.sigPair.length) throw new Error("The wallet returned no transaction signature.");

  item.signedTransactionBytes = proto.SignedTransaction.encode({
    ...signed,
    sigMap: { sigPair: [...(signed.sigMap?.sigPair ?? []), ...signatureMap.sigPair] },
  }).finish();

  const payload = {
    x402Version: 2,
    resource: challenge.resource,
    accepted: challenge.accepted,
    extensions: challenge.extensions,
    payload: { transaction: encode(proto.TransactionList.encode(list).finish()) },
  };

  return { path: endpoint.pathname + endpoint.search, body, header: encode(new TextEncoder().encode(JSON.stringify(payload))),
    conditionalPolicy: quote.conditionalPolicy };
}
