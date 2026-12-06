import { VerifyError } from "@x402/core/types";
import { accessToken, claimPayment, reconcileNativePayment, failPayment, findOrder, publicOrderStatus, reserveCheckout, type StoredOrder } from "@/server/orders";
import { assertPayment, challenge, checkoutPath, encode, facilitator, network, paymentRequirement } from "@/server/hedera-payments";
import { krakenAvailable } from "@/server/kraken";
import { supplierTransactionKey } from "@/server/worker-supplier";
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

function orderResponse(order: StoredOrder, headers?: Record<string, string>) {
  const token = accessToken(order);
  if (!token) return response({ message: "Order access is unavailable." }, 503);
  return response({ orderId: order.id, status: publicOrderStatus(order.status), accessToken: token }, order.status === "settling" ? 202 : 200, headers);
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (checkoutUpstream()) {
    return relayCheckout("/api/checkout/" + id, request).catch(relayUnavailable);
  }
  const body = await request.json().catch(() => null);
  if (typeof body?.accountId !== "string" || !/^0\.0\.[1-9]\d*$/.test(body.accountId)) {
    return response({ message: "Choose a valid Hedera testnet account." }, 400);
  }
  if (!process.env.DATABASE_URL) return response({ message: "Checkout is not configured." }, 503);

  const order = await findOrder(id);
  if (!order) return response({ message: "Quote not found." }, 404);
  if (order.status === "quoted" && order.expires_at.getTime() <= Date.now()) {
    return response({ message: "This quote expired. Find services again for a fresh price." }, 410);
  }
  if (body.accountId === order.pay_to || body.accountId === order.fee_payer) {
    return response({ message: "Use a buyer wallet separate from the seller and fee payer." }, 400);
  }
  const inbound = new URL(request.url);
  const host = request.headers.get("host");
  // Next may normalize a loopback URL to localhost; the browser checks its own origin.
  if (host && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) && inbound.protocol === "http:") {
    inbound.host = host;
  }
  const resource = new URL(checkoutPath(id), process.env.TASKROUTE_ORIGIN ?? inbound.origin).toString();
  const requirement = paymentRequirement(order);
  const header = request.headers.get("payment-signature");
  if (!header) {
    if (order.status !== "quoted") return response({ message: "This quote already has a payment attempt." }, 409);
    if (!await orderWorkerReady(order)) return fulfillmentUnavailable();
    return response({ message: "A signed testnet payment is required." }, 402,
      { "PAYMENT-REQUIRED": encode(challenge(requirement, resource)) });
  }

  let signed: ReturnType<typeof assertPayment>;
  try {
    signed = assertPayment(header, requirement, body.accountId, resource, order.id);
  } catch {
    return response({ message: "The signed payment does not match this quote." }, 400);
  }

  // The exact native signed bytes were verified before the first attempt was stored.
  if (order.status !== "quoted") {
    if (order.buyer_account !== body.accountId || order.payment_tx !== signed.transaction ||
        order.payment_fingerprint !== signed.fingerprint) {
      return response({ message: "This quote already has a different payment attempt." }, 409);
    }
    return orderResponse(await reconcileNativePayment(order));
  }

  // Verification is read-only. One retry covers a transient upstream failure before the order is claimed.
  let verified = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const verification = await facilitator.verify(signed.payload, requirement);
      if (!verification.isValid) return response({ message: "The facilitator rejected this signature." }, 422);
      verified = true;
      break;
    } catch (error) {
      const httpStatus = error instanceof VerifyError ? error.statusCode :
        Number((error instanceof Error ? error.message : "").match(/Facilitator verify failed \((\d{3})\)/)?.[1]) || null;
      console.warn("Testnet checkout verification request failed", { httpStatus, attempt: attempt + 1 });
      if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 429) {
        return response({ message: "The facilitator rejected this testnet payment. Check the wallet and quote." }, 422);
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
      if (current && current.buyer_account === body.accountId && current.payment_tx === signed.transaction &&
          current.payment_fingerprint === signed.fingerprint) return orderResponse(current);
      return response({ message: "TaskRoute cannot reserve funds for this checkout. No payment was submitted." }, 409);
    }
  } catch {
    return response({ message: "TaskRoute could not verify its reserve. No payment was submitted." }, 503);
  }

  const claimed = await claimPayment(id, body.accountId, signed.transaction, signed.fingerprint);
  if (!claimed) {
    const current = await findOrder(id);
    if (current?.status === "quoted" && current.expires_at.getTime() <= Date.now()) {
      return response({ message: "This quote expired. Find services again for a fresh price." }, 410);
    }
    if (!current || current.buyer_account !== body.accountId || current.payment_tx !== signed.transaction || current.payment_fingerprint !== signed.fingerprint) {
      return response({ message: "This quote or transaction was already used." }, 409);
    }
    return orderResponse(await reconcileNativePayment(current));
  }

  try {
    const settlement = await facilitator.settle(signed.payload, requirement);
    if (settlement.success && settlement.network === network &&
        supplierTransactionKey(settlement.transaction) === signed.transaction) {
      const reconciled = await reconcileNativePayment(claimed);
      return orderResponse(reconciled, reconciled.settlement_verified ? { "PAYMENT-RESPONSE": encode(settlement) } : undefined);
    }
    if (!settlement.success) {
      // A non-success response can still be ambiguous at the network boundary.
      return orderResponse(claimed);
    }
    await failPayment(id, signed.transaction, "The facilitator returned an unexpected settlement reference.");
    return orderResponse(await findOrder(id) ?? claimed);
  } catch {
    // Do not broadcast the same order again from here. Reconcile on status polling.
    return orderResponse(claimed);
  }
}
