import { paymentNetwork } from "../lib/capabilities";
import { createHash } from "node:crypto";
import { HTTPFacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { Transaction, TransferTransaction } from "@hiero-ledger/sdk";
import type { StoredOrder } from "./orders";
import { mirrorContainsSupplierTransfer, supplierTransactionKey } from "./worker-supplier";

export const network = paymentNetwork;
export const asset = "0.0.0";
export const facilitator = new HTTPFacilitatorClient({ url: "https://api.testnet.blocky402.com" });
const accountId = /^0\.0\.[1-9]\d*$/;
let supported: { payer: string; cacheUntil: number } | undefined;

export async function getFeePayer() {
  if (supported && supported.cacheUntil > Date.now()) return supported.payer;
  const response = await fetch("https://api.testnet.blocky402.com/supported", {
    signal: AbortSignal.timeout(8000), cache: "no-store", redirect: "error",
  });
  if (!response.ok) throw Error("The Hedera testnet facilitator is unavailable.");
  const data = await response.json();
  const kind = data.kinds?.find((item: { scheme: string; network: string; x402Version: number }) =>
    item.scheme === "exact" && item.network === network && item.x402Version === 2);
  const id = kind?.extra?.feePayer;
  if (typeof id !== "string" || !accountId.test(id)) throw Error("No Hedera testnet fee payer is advertised.");
  supported = { payer: id, cacheUntil: Date.now() + 60_000 };
  return id;
}

export function checkoutPath(id: string) {
  return "/api/checkout/" + id;
}

export function paymentRequirement(order: StoredOrder): PaymentRequirements {
  return { scheme: "exact", network, asset, amount: order.amount, payTo: order.pay_to,
    maxTimeoutSeconds: 120, extra: { feePayer: order.fee_payer, assetTransferMethod: "cryptoTransfer" } };
}

export function challenge(requirement: PaymentRequirements, resource: string): PaymentRequired {
  return {
    x402Version: 2,
    error: "Payment required to place this order.",
    resource: { url: resource, description: "TaskRoute market snapshot", mimeType: "application/json" },
    accepts: [requirement],
  };
}

export function encode(value: object) {
  return Buffer.from(JSON.stringify(value)).toString("base64");
}

export function assertPayment(header: string, requirement: PaymentRequirements, buyer: string, resource: string, idForMemo: string) {
  if (!accountId.test(buyer) || buyer === requirement.payTo || buyer === requirement.extra.feePayer ||
      header.length > 12000 || !/^[A-Za-z0-9+/]+=*$/.test(header)) throw Error("Invalid buyer or payment.");
  const payload = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as PaymentPayload;
  const offered = payload?.accepted;
  if (payload?.x402Version !== 2 || payload.resource?.url !== resource || !offered ||
      offered.scheme !== requirement.scheme || offered.network !== network || offered.asset !== asset ||
      offered.payTo !== requirement.payTo || offered.amount !== requirement.amount ||
      offered.maxTimeoutSeconds !== requirement.maxTimeoutSeconds ||
      offered.extra?.feePayer !== requirement.extra.feePayer ||
      (offered.extra?.assetTransferMethod ?? "cryptoTransfer") !== "cryptoTransfer" ||
      typeof payload.payload?.transaction !== "string") throw Error("Payment differs from the agreed quote.");

  const bytes = Buffer.from(payload.payload.transaction, "base64");
  const transfer = Transaction.fromBytes(bytes);
  const id = transfer.transactionId;
  if (!(transfer instanceof TransferTransaction) || transfer.transactionMemo !== "taskroute:" + idForMemo || !id || id.accountId?.toString() !== requirement.extra.feePayer ||
      id.scheduled || (id.nonce ?? 0) !== 0 || transfer.tokenTransfers.size !== 0 || transfer.nftTransfers.size !== 0 ||
      transfer.hbarTransfersList.length !== 2 || transfer.hbarTransfersList.some((entry) => entry.isApproved)) {
    throw Error("Expected one exact native test HBAR transfer.");
  }
  const entries = new Map(transfer.hbarTransfersList.map((entry) =>
    [entry.accountId.toString(), BigInt(entry.amount.toTinybars().toString())]));
  if (entries.get(buyer) !== -BigInt(requirement.amount) || entries.get(requirement.payTo) !== BigInt(requirement.amount)) {
    throw Error("The connected payer and transfer must match the accepted quote.");
  }

  const transaction = supplierTransactionKey(id.toString());
  if (!transaction) throw Error("Payment has no valid transaction reference.");
  return { payload, transaction, fingerprint: createHash("sha256").update(bytes).digest("hex") };
}

export async function mirrorPayment(order: StoredOrder) {
  if (!order.payment_tx || !order.buyer_account) return false;
  try {
    const response = await fetch("https://testnet.mirrornode.hedera.com/api/v1/transactions/" + order.payment_tx, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3500),
    });
    return response.ok && mirrorContainsSupplierTransfer(await response.json(), order.payment_tx, order.buyer_account, order.pay_to, order.amount);
  } catch {
    return false;
  }
}

export function formatHbar(tinybars: bigint) {
  const whole = tinybars / 100_000_000n;
  const fraction = (tinybars % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}
