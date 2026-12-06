import { VerifyError } from "@x402/core/types";
import {
  accessToken, acknowledgeNativeSubmission, beginNativeSubmission, checkoutIntakePaused, CheckoutPaused, claimPayment, failPayment, findOrder,
  publicOrderStatus, reconcileNativePayment, rejectUnsubmittedNative, reserveCheckout, type StoredOrder,
} from "@/server/orders";
import { assertPayment, challenge, checkoutPath, encode, facilitator, mirrorPayment, network, paymentRequirement } from "@/server/hedera-payments";
import { krakenAvailable } from "@/server/kraken";
import { supplierTransactionKey } from "@/server/worker-supplier";
import { readBoundedBody, readBoundedJson } from "@/server/request-json";
import { publicCheckoutBlocker } from "@/server/checkout-readiness";
import { orderWorkerReady } from "@/server/worker-readiness";

import { checkoutUpstream, relayCheckout, relayUnavailable } from "@/server/checkout-upstream";

export const runtime = "nodejs";

function response(value: object, status = 200, headers: Record<string, string> = {}) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

function fulfillmentUnavailable() {
  return response({ message: "Fulfillment is temporarily unavailable. No payment was submitted." }, 503,
    { "Retry-After": "10" });
}

function checkoutPaused(signed = false) {
  return response({ message: signed ? "New checkout is paused. Keep the original payment for recovery."
    : "New checkout is paused. You can reopen an existing order." }, 503, { "Retry-After": "15" });
}

function orderResponse(order: StoredOrder, headers?: Record<string, string>) {
  const token = accessToken(order);
  if (!token) return response({ message: "Order access is unavailable." }, 503);
  return response({ orderId: order.id, status: publicOrderStatus(order.status), accessToken: token }, order.status === "settling" ? 202 : 200, headers);
}

function notSubmitted(message: string, status: 400 | 410 | 422) {
  return response({ message, paymentState: "not-submitted" }, status);
}

function retryNativePayment() {
  return response({ message: "Retry the original signed payment while it is valid. Do not send another payment." },
    503, { "Retry-After": "15" });
}

type SignedPayment = ReturnType<typeof assertPayment>;
type Requirement = ReturnType<typeof paymentRequirement>;

function samePayment(order: StoredOrder | null, buyer: string, signed: SignedPayment) {
  return order !== null && order.buyer_account === buyer && order.payment_tx === signed.transaction &&
    order.payment_fingerprint === signed.fingerprint;
}

async function finishNativePayment(order: StoredOrder, signed: SignedPayment, requirement: Requirement) {
  const submitted = await beginNativeSubmission(order);
  if (!submitted) {
    const current = await findOrder(order.id) ?? order;
    if (current.settlement_verified || current.native_payment_acknowledged_at) return orderResponse(current);
    return retryNativePayment();
  }
  const unresolved = () => submitted.native_payment_submissions === 2 ? orderResponse(submitted) : retryNativePayment();
  try {
    const settlement = await facilitator.settle(signed.payload, requirement);
    if (!settlement.success) return unresolved();
    if (settlement.network !== network || supplierTransactionKey(settlement.transaction) !== signed.transaction) {
      await failPayment(order.id, signed.transaction, "The facilitator returned an unexpected settlement reference.");
      return orderResponse(await findOrder(order.id) ?? submitted);
    }
    await acknowledgeNativeSubmission(submitted);
    const reconciled = await reconcileNativePayment(submitted);
    return orderResponse(reconciled, reconciled.settlement_verified ? { "PAYMENT-RESPONSE": encode(settlement) } : undefined);
  } catch {
    return unresolved();
  }
}

async function resumeNativePayment(order: StoredOrder, signed: SignedPayment, requirement: Requirement) {
  if (order.status !== "settling" || order.native_payment_submissions == null || order.native_payment_acknowledged_at) {
    return orderResponse(await reconcileNativePayment(order));
  }
  const expired = signed.validUntil.getTime() <= Date.now() || order.deadline_at.getTime() <= Date.now();
  if (order.native_payment_submissions === 0 && expired) {
    const message = "The original signed payment expired before submission. Check a fresh quote.";
    if (await rejectUnsubmittedNative(order, message)) return notSubmitted(message, 410);
  }

  const observed = await mirrorPayment(order);
  const current = await reconcileNativePayment(order, false, observed);
  if (current.status !== "settling" || expired || (current.native_payment_submissions ?? 2) >= 2) {
    return orderResponse(current);
  }
  // Only a buyer replaying the original signed bytes can recover an unacknowledged attempt.
  // Hedera deduplicates the exact transaction ID. No server-generated replacement is allowed.
  if (observed !== "unseen" || !await orderWorkerReady(current) ||
      (current.subcontract_kind === "conditional_market" && !await krakenAvailable())) return retryNativePayment();
  return finishNativePayment(current, signed, requirement);
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const header = request.headers.get("payment-signature");
  if (checkoutUpstream()) {
    const body = await readBoundedBody(request);
    if (body.status !== 200) return response({ message: body.message }, body.status);
    // The checkout origin owns payment claims, so it checks whether signed bytes can resume a recorded attempt.
    if (!header) {
      const blocker = await publicCheckoutBlocker();
      if (blocker) return blocker === "paused" ? checkoutPaused() : fulfillmentUnavailable();
    }
    return relayCheckout("/api/checkout/" + id, request, body.value).catch(relayUnavailable);
  }
  const parsed = await readBoundedJson(request);
  if (parsed.status !== 200) return response({ message: parsed.message }, parsed.status);
  const body = parsed.value;
  if (typeof body?.accountId !== "string" || !/^0\.0\.[1-9]\d*$/.test(body.accountId)) {
    return response({ message: "Choose a valid Hedera testnet account." }, 400);
  }
  if (!process.env.DATABASE_URL) return response({ message: "Checkout is not configured." }, 503);

  let order = await findOrder(id);
  if (!order) return response({ message: "Quote not found." }, 404);
  if (order.status === "needs_review" && order.buyer_payment_resolution === "failed" && order.payment_tx === null) {
    return notSubmitted(order.failure ?? "The payment was rejected before submission.", 422);
  }
  if (order.status === "quoted" && order.expires_at.getTime() <= Date.now()) {
    const message = "This quote expired. Find services again for a fresh price.";
    if (!header) return response({ message }, 410);
    if (await rejectUnsubmittedNative(order, message)) return notSubmitted(message, 410);
    order = await findOrder(id);
    if (!order) return response({ message: "Quote not found." }, 404);
  }
  if (body.accountId === order.pay_to || body.accountId === order.fee_payer) {
    const message = "Use a buyer wallet separate from the seller and fee payer.";
    return order.status === "quoted" ? notSubmitted(message, 400) : response({ message }, 400);
  }
  const inbound = new URL(request.url);
  const host = request.headers.get("host");
  // Next may normalize a loopback URL to localhost; the browser checks its own origin.
  if (host && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) && inbound.protocol === "http:") {
    inbound.host = host;
  }
  const resource = new URL(checkoutPath(id), process.env.TASKROUTE_ORIGIN ?? inbound.origin).toString();
  const requirement = paymentRequirement(order);
  if (!header) {
    if (order.status !== "quoted") return response({ message: "This quote already has a payment attempt." }, 409);
    if (await checkoutIntakePaused(order.pay_to)) return checkoutPaused();
    if (!await orderWorkerReady(order)) return fulfillmentUnavailable();
    return response({ message: "A signed testnet payment is required." }, 402,
      { "PAYMENT-REQUIRED": encode(challenge(requirement, resource)) });
  }

  let signed: ReturnType<typeof assertPayment>;
  try {
    signed = assertPayment(header, requirement, body.accountId, resource, order.id);
  } catch {
    const message = "The signed payment does not match this quote.";
    return order.status === "quoted" ? notSubmitted(message, 400) : response({ message }, 400);
  }

  if (order.status !== "quoted") {
    if (!samePayment(order, body.accountId, signed)) {
      return response({ message: "This quote already has a different payment attempt." }, 409);
    }
    if (order.native_payment_submissions === 0 && order.buyer_payment_resolution === "failed") {
      return notSubmitted(order.failure ?? "The signed payment expired before submission.", 410);
    }
    return resumeNativePayment(order, signed, requirement);
  }

  if (await checkoutIntakePaused(order.pay_to)) return checkoutPaused(true);
  const quoted = order;
  const buyer = body.accountId;
  async function rejectBeforeSubmitting(message: string, status: 410 | 422) {
    if (await rejectUnsubmittedNative(quoted, message)) return notSubmitted(message, status);
    const current = await findOrder(id);
    if (current && samePayment(current, buyer, signed)) return resumeNativePayment(current, signed, requirement);
    return response({ message: "The state of this checkout changed. Verify the original payment before trying again." }, 409);
  }

  if (signed.validUntil.getTime() <= Date.now()) {
    return rejectBeforeSubmitting("The signed payment expired before submission. Check a fresh quote.", 410);
  }
  // Verification is read-only. One retry covers a transient upstream failure before the order is claimed.
  let verified = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const verification = await facilitator.verify(signed.payload, requirement);
      if (!verification.isValid) return rejectBeforeSubmitting("The facilitator rejected this signature.", 422);
      verified = true;
      break;
    } catch (error) {
      const httpStatus = error instanceof VerifyError ? error.statusCode :
        Number((error instanceof Error ? error.message : "").match(/Facilitator verify failed \((\d{3})\)/)?.[1]) || null;
      console.warn("Testnet checkout verification request failed", { httpStatus, attempt: attempt + 1 });
      if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 429) {
        return rejectBeforeSubmitting("The facilitator rejected this testnet payment. Check the wallet and quote.", 422);
      }
    }
  }
  if (!verified) return response({ message: "The testnet facilitator is unavailable. Retry the same payment." }, 503);

  if (!await orderWorkerReady(order)) return fulfillmentUnavailable();
  if (order.subcontract_kind === "conditional_market" && !await krakenAvailable()) {
    return response({ message: "Kraken is temporarily unavailable. No payment was submitted. Retry this same payment." },
      503, { "Retry-After": "10" });
  }

  try {
    if (!await reserveCheckout(order, "native")) {
      const current = await findOrder(id);
      if (current && samePayment(current, body.accountId, signed)) return resumeNativePayment(current, signed, requirement);
      return response({ message: "TaskRoute cannot reserve funds for this checkout. No payment was submitted." }, 409);
    }
  } catch (error) {
    if (error instanceof CheckoutPaused) return checkoutPaused(true);
    return response({ message: "TaskRoute could not verify its reserve. No payment was submitted." }, 503);
  }

  const claimed = await claimPayment(id, body.accountId, signed.transaction, signed.fingerprint, signed.validUntil);
  if (claimed) return finishNativePayment(claimed, signed, requirement);
  const current = await findOrder(id);
  if (current && samePayment(current, body.accountId, signed)) return resumeNativePayment(current, signed, requirement);
  if (current?.status === "quoted" &&
      (current.expires_at.getTime() <= Date.now() || signed.validUntil.getTime() <= Date.now())) {
    return rejectBeforeSubmitting("This quote or signed payment expired. Check a fresh price.", 410);
  }
  return response({ message: "This quote or transaction was already used." }, 409);
}
