import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { paymentNetwork } from "../../lib/capabilities";
import { decodeX402Header } from "../x402-header";

export type QualifiedRoutePolicy = {
  endpoint: string;
  resourceUrl?: string;
  network: typeof paymentNetwork;
  asset: string;
  payTo: string;
  feePayer: string;
  maxAmount: bigint;
  minTimeoutSeconds: number;
  maxTimeoutSeconds: number;
};

const maxTransfer = (1n << 63n) - 1n;
const accountId = /^0\.0\.[1-9]\d{0,18}$/;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function approvedUrl(value: string) {
  const url = URL.parse(value);
  return url && url.protocol === "https:" && !url.username && !url.password &&
    !value.includes("#") && value === value.trim() ? url : null;
}

function approvedTerm(value: unknown, policy: QualifiedRoutePolicy): PaymentRequirements | null {
  const term = record(value);
  const extra = record(term?.extra);
  const allowedKeys = new Set(["scheme", "network", "asset", "amount", "payTo", "maxTimeoutSeconds", "extra"]);
  if (!term || Object.keys(term).some(key => !allowedKeys.has(key))) return null;
  if (term?.scheme !== "exact" || term.network !== policy.network ||
      term.asset !== policy.asset || term.payTo !== policy.payTo || extra?.feePayer !== policy.feePayer ||
      (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== "cryptoTransfer") ||
      typeof term.amount !== "string" || !/^[1-9]\d{0,18}$/.test(term.amount) || BigInt(term.amount) > policy.maxAmount ||
      typeof term.maxTimeoutSeconds !== "number" || !Number.isSafeInteger(term.maxTimeoutSeconds) ||
      term.maxTimeoutSeconds < policy.minTimeoutSeconds || term.maxTimeoutSeconds > policy.maxTimeoutSeconds) return null;
  // x402 v2 sellers match the echoed `accepted` terms against their own, and require every advertised `extra`
  // field to be present (e.g. Rhizo's `usdAtomic`). Keep short scalar fields; payee, amount, asset and fee payer
  // stay pinned to policy and the executor independently checks the signed transfer.
  const supplierExtra = Object.fromEntries(Object.entries(extra).filter(([key, value]) =>
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) && key !== "__proto__" &&
    (typeof value === "string" && value.length <= 256 || typeof value === "boolean" ||
      typeof value === "number" && Number.isFinite(value))));
  // Dropping an unsupported field would change the seller's exact accepted terms while still quoting it.
  if (Object.keys(supplierExtra).length !== Object.keys(extra).length ||
      Object.keys(supplierExtra).length > 16) return null;
  return {
    scheme: "exact", network: policy.network, asset: policy.asset, amount: term.amount, payTo: policy.payTo,
    maxTimeoutSeconds: term.maxTimeoutSeconds,
    extra: {
      ...supplierExtra,
      feePayer: policy.feePayer,
      ...(extra.assetTransferMethod === "cryptoTransfer" && { assetTransferMethod: "cryptoTransfer" }),
    },
  };
}

export function readQualifiedChallenge(header: string, policy: QualifiedRoutePolicy): {
  paymentRequired: PaymentRequired; requirement: PaymentRequirements;
} {
  const endpoint = approvedUrl(policy.endpoint);
  const alternate = policy.resourceUrl === undefined ? endpoint : approvedUrl(policy.resourceUrl);
  if (!endpoint || alternate?.origin !== endpoint.origin || policy.network !== paymentNetwork ||
      (policy.asset !== "0.0.0" && !accountId.test(policy.asset)) || !accountId.test(policy.payTo) ||
      !accountId.test(policy.feePayer) || typeof policy.maxAmount !== "bigint" || policy.maxAmount < 1n ||
      policy.maxAmount > maxTransfer || !Number.isSafeInteger(policy.minTimeoutSeconds) ||
      !Number.isSafeInteger(policy.maxTimeoutSeconds) || policy.minTimeoutSeconds < 1 ||
      policy.maxTimeoutSeconds < policy.minTimeoutSeconds || policy.maxTimeoutSeconds > 300) {
    throw Error("Invalid qualified supplier policy.");
  }

  let challenge: Record<string, unknown> | null;
  try {
    const value = header.trim();
    if (!value.startsWith("{") && !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw Error();
    challenge = record(decodeX402Header(header));
  } catch {
    throw Error("Malformed supplier payment challenge.");
  }

  if (challenge?.x402Version !== 2 || !Array.isArray(challenge.accepts)) {
    throw Error("Malformed supplier payment challenge.");
  }
  const resource = record(challenge.resource);
  if (typeof resource?.url !== "string" || resource.mimeType !== "application/json" ||
      (resource.url !== policy.endpoint && resource.url !== policy.resourceUrl)) {
    throw Error("Supplier did not quote the approved JSON resource.");
  }

  const eligible = challenge.accepts.flatMap(value => {
    const term = approvedTerm(value, policy);
    return term ? [term] : [];
  });
  if (eligible.length !== 1) throw Error("Supplier challenge did not offer exactly one approved payment term within the approved testnet route and spend limit.");
  const [requirement] = eligible;
  return {
    requirement,
    paymentRequired: { x402Version: 2, resource: { url: resource.url, mimeType: resource.mimeType }, accepts: [requirement] },
  };
}
