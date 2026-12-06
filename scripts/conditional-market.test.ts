import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { AccountId, Hbar, PrivateKey, Transaction, TransactionId, TransferTransaction } from "@x402/hedera";
import { Pool } from "pg";
import { conditionalMarketExample, meetsThreshold } from "../lib/conditional-market";
import { conditionalOracleResult, planConditionalMarketTask } from "../server/market-task";
import { krakenReading } from "../server/kraken";
import { beginSupplierAttempt, buyerOrderView, claimConditionalOrder, claimPaidOrder, claimRefundOrder, findOrder,
  issueQuote, listSupplierReviews, pruneUnusedQuotes, QuoteCapacityReached, recordConditionalDecision, recoverStaleFulfillment } from "../server/orders";
import { inspectCheckout } from "../server/checkout-readiness";
import { runSupplierWorkerOnce } from "../server/worker";
import { prepareSupplierPayment } from "../server/execution/executor";
import { reconcileSupplierReview } from "../server/refunds";
import { getSupplierQuote, supplierPayTo, supplierTransactionKey } from "../server/worker-supplier";
import { quoteRequest } from "../server/quotes";
import { encode, facilitator, paymentRequirement } from "../server/hedera-payments";
import { publishWorkerHeartbeat, workerProtocolVersion } from "../server/worker-readiness";
import { POST as nativeCheckout } from "../app/api/checkout/[id]/route";
import { GET as readReceipt } from "../app/api/orders/[id]/route";

const policy = { direction: "below", thresholdUsd: "50000" } as const;
const feePayer = "0.0.7162784";
const oracle = "https://oracle7-production.up.railway.app";

function krakenData(price: string, time = new Date().toISOString()) {
  return { error: [], result: { trades: [{ symbol: "BTC/USD", price, trade_ts: time }] } };
}

function oracleOffer(amount: string) {
  return new Response(null, { status: 402, headers: { "payment-required": JSON.stringify({
    x402Version: 2, resource: { url: oracle + "/quote/:pair", mimeType: "application/json" },
    accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount,
      payTo: supplierPayTo, maxTimeoutSeconds: 120, extra: { feePayer } }],
  }) } });
}

test("uses a strict buyer threshold and validates the timestamped BTC/USD input", () => {
  assert.deepEqual(planConditionalMarketTask(conditionalMarketExample)?.conditionalVerification, policy);
  assert.deepEqual(planConditionalMarketTask("Check whether Bitcoin is under $50,000 and confirm it with Oracle7 only if Kraken is also below.")?.conditionalVerification, policy);
  assert.equal(planConditionalMarketTask("Check whether Bitcoin is under $50,000 and confirm it with Oracle7 only if Kraken is also above."), null);
  assert.equal(planConditionalMarketTask(conditionalMarketExample.replace("BTC", "ETH")), null);
  assert.equal(planConditionalMarketTask(conditionalMarketExample + " and buy BTC"), null);
  assert.equal(meetsThreshold("50000.00000000", policy), false);
  assert.equal(meetsThreshold("50000.00000000", { ...policy, direction: "above" }), false);
  assert.equal(meetsThreshold("49999.99999999", policy), true);
  assert.equal(krakenReading(krakenData("49999.99")).priceUsd, "49999.99");
  assert.throws(() => krakenReading(krakenData("50001", new Date(Date.now() - 121_000).toISOString())), /recent/);
  assert.throws(() => krakenReading(krakenData("50001", new Date(Date.now() + 3600).toISOString())), /recent/);
  assert.throws(() => krakenReading(krakenData("NaN")), /valid/);
  assert.throws(() => krakenReading({ result: { trades: [] } }), /valid/);
  const observedAt = new Date().toISOString();
  const decision = { branch: "purchase", primary: krakenReading(krakenData("49000", observedAt)) } as const;
  const snapshot = { pair: "BTC-USD", price: 49000, source: "Coinbase" };
  assert.equal(conditionalOracleResult(policy, { ...snapshot, observedAt }, decision).conditionalOutcome, "both-reported-trigger");
  assert.equal(conditionalOracleResult(policy, snapshot, decision).conditionalOutcome, "hold-for-review");
  const earlier = new Date(Date.now() - 35_000).toISOString();
  assert.equal(conditionalOracleResult(policy, { ...snapshot, observedAt: earlier }, decision).conditionalOutcome, "hold-for-review");
  assert.equal(conditionalOracleResult(policy, { ...snapshot, price: 50000, observedAt }, decision).conditionalOutcome, "hold-for-review");
  assert.equal(conditionalOracleResult(policy, { ...snapshot, source: "Kraken", observedAt }, decision).conditionalOutcome, "hold-for-review");
  assert.equal(conditionalOracleResult(policy, snapshot, decision).confirmation?.observedAt, null);
  assert.throws(() => conditionalOracleResult(policy, { ...snapshot, pair: "ETH-USD" }, decision), /different pair/);
});

test("quotes the capped conditional branch without fetching or paying for a trade", async context => {
  const fetches = context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(target), oracle + "/quote/BTC-USD");
    assert.equal(new Headers(init?.headers).has("payment-signature"), false);
    return oracleOffer("1000000");
  });
  const response = await quoteRequest({ task: conditionalMarketExample, maxPrice: "0.014", deadline: "asap" });
  const quote = await response.json();
  assert.equal(quote.kind, "budget");
  assert.equal(quote.capabilityId, "conditional-market-verification");
  assert.equal(quote.supplierMinimum, "0.01");
  assert.equal(quote.quote, undefined);
  assert.equal(fetches.mock.callCount(), 1);
});

test("a missing conditional supplier stops checkout and tells the buyer which step is unavailable", async context => {
  const fetches = context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL) => {
    assert.equal(String(target), oracle + "/quote/BTC-USD");
    return new Response(null, { status: 404 });
  });
  const response = await quoteRequest({ task: conditionalMarketExample, maxPrice: "0.05", deadline: "asap" });
  assert.equal(response.status, 503);
  const quote = await response.json();
  assert.equal(quote.kind, "unavailable");
  assert.match(quote.message, /Oracle7 could not quote the confirmation.*not been charged/);
  assert.equal(quote.quote, undefined);
  assert.equal(fetches.mock.callCount(), 1);
});

const fixtureDatabase = process.env.TASKROUTE_TEST_DATABASE_URL;
test("conditional orders enforce the saved branch through concurrent claims, recovery, and supplier settlement",
  { skip: !fixtureDatabase }, async context => {
    const db = new Pool({ connectionString: fixtureDatabase });
    const schema = "conditional_test_" + randomUUID().replaceAll("-", "");
    await db.query("CREATE SCHEMA " + schema);
    const url = new URL(fixtureDatabase!);
    url.searchParams.set("options", "-c search_path=" + schema);
    process.env.DATABASE_URL = url.toString();

    const seller = "0.0.12341";
    const buyer = "0.0.43212";
    const wallet = { account: seller, key: PrivateKey.generateED25519() };
    const checkoutOrigin = "http://localhost:4344";
    process.env.HEDERA_SELLER_ACCOUNT_ID = seller;
    process.env.TASKROUTE_ORIGIN = checkoutOrigin;
    process.env.ORDER_ACCESS_SECRET = "isolated conditional native checkout secret";
    process.env.TASKROUTE_JOB_COST_TINYBARS = "0";
    process.env.TASKROUTE_BUILD_SHA = "6".repeat(40);
    const legacyId = "00000000-0000-4000-8000-000000000005";
    await db.query("CREATE TABLE " + schema + ".taskroute_orders (" +
      "id uuid PRIMARY KEY, task text NOT NULL, pair text NOT NULL, amount bigint NOT NULL, supplier_budget bigint NOT NULL," +
      "pay_to text NOT NULL, fee_payer text NOT NULL, expires_at timestamptz NOT NULL, deadline_at timestamptz NOT NULL," +
      "status text NOT NULL DEFAULT 'quoted', buyer_account text, payment_tx text UNIQUE, settlement_verified boolean NOT NULL DEFAULT false," +
      "supplier_tx text UNIQUE, supplier_intent bigint NOT NULL DEFAULT 0, supplier_cost bigint NOT NULL DEFAULT 0," +
      "refund_tx text UNIQUE, refund_amount bigint NOT NULL DEFAULT 0, result jsonb, failure text, Updated_at timestamptz NOT NULL DEFAULT now()," +
      "subcontract_kind text CHECK (subcontract_kind='market_brief'))");
    await db.query("INSERT INTO " + schema + ".taskroute_orders (id,task,pair,amount,supplier_budget,pay_to,fee_payer,expires_at," +
      "deadline_at,status,settlement_verified,result,subcontract_kind) VALUES ($1,'Completed v5 brief','BTC-USD',2000000,1000000,$2,$3," +
      "now(),now(),'delivered',true,'{\"kind\":\"text\",\"content\":\"Saved v5 receipt\"}'::jsonb,'market_brief')",
      [legacyId,seller,feePayer]);
    let krakenPrice = "50000";
    let oraclePrice = 49000;
    let oracleAgeSeconds = 0;
    let supplierCharge = "1000000";
    let krakenReads = 0;
    let krakenUnavailable = false;
    let signedRequests = 0;
    let withheld = false;
    let malformed = false;
    const supplierTransactions = new Set<string>();
    const buyerTransactions = new Map<string, string>();
    let nativeSettlements = 0;
    context.mock.method(facilitator, "verify", async () => ({ isValid: true }));
    context.mock.method(facilitator, "settle", async (payment: { payload: { transaction: string } }) => {
      nativeSettlements++;
      const signed = Transaction.fromBytes(Buffer.from(payment.payload.transaction, "base64"));
      return { success: true, network: "hedera:testnet", transaction: supplierTransactionKey(signed.transactionId!.toString())! };
    });
    context.mock.method(globalThis, "fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
      const request = String(target);
      if (request === "https://api.testnet.blocky402.com/supported") return Response.json({
        kinds: [{ scheme: "exact", network: "hedera:testnet", x402Version: 2, extra: { feePayer } }],
      });
      if (request.endsWith("/accounts/" + seller)) return Response.json({
        account: seller, deleted: false, balance: { balance: 100_000_000 },
      });
      if (request.startsWith("https://api.kraken.com/")) {
        krakenReads++;
        if (krakenUnavailable) return new Response(null, { status: 503 });
        return Response.json(krakenData(krakenPrice));
      }
      if (request.includes("/transactions/")) {
        const tx = request.split("/").at(-1)!;
        const orderId = buyerTransactions.get(tx);
        if (orderId) return Response.json({ transactions: [{
          transaction_id: tx, name: "CRYPTOTRANSFER", result: "SUCCESS", scheduled: false, nonce: 0,
          memo_base64: Buffer.from("taskroute:" + orderId).toString("base64"),
          token_transfers: [], nft_transfers: [],
          transfers: [{ account: buyer, amount: -1_500_000 }, { account: seller, amount: 1_500_000 }],
        }] });
        return (withheld || !supplierTransactions.has(tx)) ? new Response(null, { status: 404 }) : Response.json({ transactions: [{
          transaction_id: tx, name: "CRYPTOTRANSFER", result: "SUCCESS",
          transfers: [{ account: seller, amount: -1_000_000 }, { account: supplierPayTo, amount: 1_000_000 }],
        }] });
      }
      assert.equal(request, oracle + "/quote/BTC-USD");
      const signature = new Headers(init?.headers).get("payment-signature");
      if (!signature) return oracleOffer(supplierCharge);
      signedRequests++;
      const { payload } = JSON.parse(Buffer.from(signature, "base64").toString("utf8"));
      const tx = supplierTransactionKey(Transaction.fromBytes(Buffer.from(payload.transaction, "base64")).transactionId!.toString())!;
      supplierTransactions.add(tx);
      if (withheld) throw Error("Supplier HTTP response was lost.");
      if (malformed) return new Response("Malformed output", { status: 200 });
      return Response.json({ pair: "BTC-USD", price: oraclePrice, source: "Coinbase spot candles", observedAt: new Date(Date.now() - oracleAgeSeconds * 1000).toISOString() }, {
        headers: { "payment-response": JSON.stringify({ success: true, network: "hedera:testnet", transaction: tx }) },
      });
    });
    async function settled(sequence: number, deadlineMs = 60000) {
      const order = await issueQuote({ task: conditionalMarketExample, pair: "BTC-USD", amount: "1500000",
        supplierBudget: "1000000", payTo: seller, feePayer, marketPlan: planConditionalMarketTask(conditionalMarketExample)!,
        deadlineAt: new Date(Date.now() + deadlineMs), expiresAt: new Date(Date.now() + 30_000),
      });
      const path = "/api/checkout/" + order.id;
      const params = { params: Promise.resolve({ id: order.id }) };
      const request = (header?: string) => new Request(checkoutOrigin + path, { method: "POST", body: JSON.stringify({ accountId: buyer }),
        headers: header ? { "payment-signature": header } : undefined });
      const challenge = await nativeCheckout(request(), params);
      assert.equal(challenge.status, 402, await challenge.clone().text());
      const transfer = new TransferTransaction().setTransactionId(TransactionId.generate(AccountId.fromString(feePayer)))
        .setNodeAccountIds([AccountId.fromString("0.0.3")]).setTransactionMemo("taskroute:" + order.id)
        .addHbarTransfer(buyer, Hbar.fromTinybars("-1500000")).addHbarTransfer(seller, Hbar.fromTinybars("1500000")).freeze();
      await transfer.sign(PrivateKey.generateED25519());
      const reference = supplierTransactionKey(transfer.transactionId!.toString())!;
      buyerTransactions.set(reference, order.id);
      const signed = encode({ x402Version: 2, resource: { url: checkoutOrigin + path }, accepted: paymentRequirement(order),
        payload: { transaction: Buffer.from(transfer.toBytes()).toString("base64") } });
      if (sequence === 1) {
        krakenUnavailable = true;
        const paused = await nativeCheckout(request(signed), params);
        assert.equal(paused.status, 503);
        assert.match((await paused.json()).message, /Kraken.*No payment was submitted/);
        assert.equal(nativeSettlements, 0);
        krakenUnavailable = false;
      }
      const paid = await nativeCheckout(request(signed), params);
      assert.equal(paid.status, 200, await paid.clone().text());
      const access = await paid.json();
      assert.equal(access.status, "paid");
      assert.equal((await findOrder(order.id))?.status, "subcontract_paid");
      if (sequence === 1) {
        const replay = await nativeCheckout(request(signed), params);
        assert.equal((await replay.json()).accessToken, access.accessToken);
        assert.equal(nativeSettlements, 1);
      }
      return { id: order.id, token: access.accessToken };
    }
    try {
      assert.equal((await findOrder(legacyId))?.result?.content, "Saved v5 receipt");
      await publishWorkerHeartbeat(seller);
      process.env.TASKROUTE_JOB_COST_TINYBARS = "5000000";
      assert.equal((await inspectCheckout()).blocker, null);
      process.env.TASKROUTE_JOB_COST_TINYBARS = "0";
      const gateOrder = await issueQuote({ task: conditionalMarketExample, pair: "BTC-USD", amount: "1500000",
        supplierBudget: "1000000", payTo: seller, feePayer, marketPlan: planConditionalMarketTask(conditionalMarketExample)!,
        deadlineAt: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 30_000) });
      const gateRequest = () => nativeCheckout(new Request(checkoutOrigin + "/api/checkout/" + gateOrder.id,
        { method: "POST", body: JSON.stringify({ accountId: buyer }) }), { params: Promise.resolve({ id: gateOrder.id }) });
      await db.query("INSERT INTO " + schema + ".taskroute_worker_instances SELECT seller,network,5,$1::uuid,observed_at," +
        "queue_progress_at,queue_healthy,rhizo_enabled,build_sha FROM " + schema + ".taskroute_worker_instances WHERE protocol_version=$2",
        [randomUUID(), workerProtocolVersion]);
      assert.equal((await gateRequest()).status, 503);
      await db.query("DELETE FROM " + schema + ".taskroute_worker_instances WHERE protocol_version=5");
      delete process.env.TASKROUTE_BUILD_SHA;
      assert.equal((await gateRequest()).status, 503, "Conditional checkout requires a known web SHA.");
      process.env.TASKROUTE_BUILD_SHA = "7".repeat(40);
      assert.equal((await gateRequest()).status, 503);
      process.env.TASKROUTE_BUILD_SHA = "6".repeat(40);
      assert.equal((await gateRequest()).status, 402);
      await db.query("UPDATE " + schema + ".taskroute_worker_instances SET build_sha=NULL");
      assert.equal((await gateRequest()).status, 503, "A current worker without a SHA cannot accept conditional checkout.");
      await publishWorkerHeartbeat(seller);
      krakenUnavailable = true;
      const outage = await quoteRequest({ task: conditionalMarketExample, maxPrice: "0.1", deadline: "asap" });
      assert.equal(outage.status, 503);
      const unavailable = await outage.json();
      assert.match(unavailable.message, /Kraken.*not been charged/);
      assert.equal(unavailable.quote, undefined);
      krakenUnavailable = false;
      krakenReads = 0;

      const { id: skipped, token } = await settled(1);
      assert.equal(await claimPaidOrder(seller, true), null, "The v5 single-supplier queue must not pick conditional work.");
      assert.equal(await runSupplierWorkerOnce(wallet), true);
      const skip = (await findOrder(skipped))!;
      assert.equal(skip.status, "delivered");
      assert.equal(skip.supplier_tx, null);
      assert.equal(buyerOrderView(skip).conditionalReceipt?.unusedSupplierTinybars, "1000000");
      assert.equal(signedRequests, 0);
      const receiptUrl = checkoutOrigin + "/api/orders/" + skipped;
      const receiptParams = { params: Promise.resolve({ id: skipped }) };
      assert.equal((await readReceipt(new Request(receiptUrl), receiptParams)).status, 404);
      const deliveredReceipt = await readReceipt(new Request(receiptUrl, { headers: { Authorization: "Bearer " + token } }), receiptParams);
      assert.equal((await deliveredReceipt.json()).conditionalReceipt.spendStatus, "skipped");

      const { id: resumed } = await settled(2);
      const claimed = (await claimConditionalOrder(seller))!;
      assert.equal(claimed.order.id, resumed);
      assert.equal(await beginSupplierAttempt(resumed, feePayer + "-1796450100-123456789", "1000000", undefined, claimed.claim),
        false, "No spend until the decision is committed.");
      await recordConditionalDecision(claimed.order, claimed.claim, krakenReading(krakenData("49000")));
      await db.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '91 seconds' WHERE id=$1", [resumed]);
      krakenPrice = "51000";
      const readsBeforeResume = krakenReads;
      await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);
      const delivered = (await findOrder(resumed))!;
      assert.equal(delivered.status, "delivered");
      assert.equal(delivered.conditional_decision?.primary.priceUsd, "49000");
      assert.equal(buyerOrderView(delivered).conditionalReceipt?.spendStatus, "purchased");
      assert.equal(buyerOrderView(delivered).conditionalReceipt?.outcome, "both-reported-trigger");
      assert.equal(krakenReads, readsBeforeResume, "A resumed order uses the original decision.");
      assert.equal(signedRequests, 1);

      krakenPrice = "49000";
      oraclePrice = 51000;
      const { id: disagreement } = await settled(3);
      await runSupplierWorkerOnce(wallet);
      assert.equal(buyerOrderView((await findOrder(disagreement))!).conditionalReceipt?.outcome, "hold-for-review");

      const { id: tooLate } = await settled(9);
      await db.query("UPDATE " + schema + ".taskroute_orders SET deadline_at=now()+interval '10 seconds' WHERE id=$1", [tooLate]);
      await runSupplierWorkerOnce(wallet);
      assert.equal((await findOrder(tooLate))?.status, "needs_review");
      assert.equal((await findOrder(tooLate))?.supplier_tx, null);
      assert.equal(signedRequests, 2);

      const { id: staleDecision } = await settled(11);
      const staleClaim = (await claimConditionalOrder(seller))!;
      assert.equal(staleClaim.order.id, staleDecision);
      await recordConditionalDecision(staleClaim.order, staleClaim.claim, krakenReading(krakenData("49000")));
      const staleObservedAt = new Date(Date.now() - 125_000).toISOString();
      await db.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '91 seconds'," +
        "conditional_decision=jsonb_set(conditional_decision,'{primary,observedAt}',to_jsonb($2::text)) WHERE id=$1", [staleDecision, staleObservedAt]);
      await runSupplierWorkerOnce(wallet);
      assert.equal((await findOrder(staleDecision))?.status, "needs_review");
      assert.equal((await findOrder(staleDecision))?.supplier_tx, null);
      assert.equal(signedRequests, 2, "A stale saved decision cannot authorize a supplier purchase.");

      supplierCharge = "1000001";
      const { id: overCap } = await settled(4);
      await runSupplierWorkerOnce(wallet);
      assert.equal((await findOrder(overCap))?.status, "needs_review");
      assert.equal((await findOrder(overCap))?.supplier_tx, null);
      assert.equal(signedRequests, 2);

      const { id: expired } = await settled(5);
      await db.query("UPDATE " + schema + ".taskroute_orders SET deadline_at=now()-interval '1 second' WHERE id=$1", [expired]);
      await runSupplierWorkerOnce(wallet);
      assert.equal((await findOrder(expired))?.status, "needs_review");
      assert.equal(signedRequests, 2);

      supplierCharge = "1000000";
      withheld = true;
      const { id: ambiguous } = await settled(6);
      await runSupplierWorkerOnce(wallet);
      const waiting = await findOrder(ambiguous);
      assert.equal(waiting?.status, "needs_review");
      assert.ok(waiting?.supplier_tx);
      await runSupplierWorkerOnce(wallet);
      assert.equal(signedRequests, 3, "An uncertain supplier transfer never triggers a second purchase.");
      await db.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '1 hour' WHERE id=$1", [ambiguous]);
      const refundCandidate = await claimRefundOrder(seller);
      assert.ok(refundCandidate, "An earlier order without a supplier debit is eligible for a refund.");
      assert.notEqual(refundCandidate.id, ambiguous, "An unknown supplier settlement blocks a refund.");
      assert.equal((await findOrder(ambiguous))?.status, "needs_review");
      withheld = false;
      const [lostOutput] = await listSupplierReviews(seller, ambiguous);
      assert.ok(lostOutput);
      assert.equal(await reconcileSupplierReview(seller, lostOutput), "confirmed-debit");
      const reconciled = (await findOrder(ambiguous))!;
      assert.equal(reconciled.supplier_cost, "1000000");
      assert.equal(reconciled.supplier_tx, waiting.supplier_tx);
      assert.equal(reconciled.result, null);
      assert.equal(reconciled.status, "needs_review");
      await db.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '1 hour' WHERE id=$1", [ambiguous]);
      assert.equal((await claimRefundOrder(seller))?.id, ambiguous, "An indexed debit without usable output permits refund handling.");
      assert.equal(signedRequests, 3, "Reconciling a lost result cannot start a replacement purchase.");
      oraclePrice = 49000;
      oracleAgeSeconds = 125;
      const { id: staleConfirmation } = await settled(10);
      await runSupplierWorkerOnce(wallet);
      const stale = (await findOrder(staleConfirmation))!;
      assert.equal(stale.status, "delivered");
      assert.equal(buyerOrderView(stale).conditionalReceipt?.outcome, "hold-for-review");
      assert.equal(buyerOrderView(stale).conditionalReceipt?.actualSupplierTinybars, "1000000");
      oracleAgeSeconds = 0;

      async function claimAndPrepare(sequence: number) {
        const { id } = await settled(sequence);
        const claim = (await claimConditionalOrder(seller))!;
        assert.equal(claim.order.id, id);
        await recordConditionalDecision(claim.order, claim.claim, krakenReading(krakenData("49000")));
        return { id, claim, prepared: await prepareSupplierPayment(wallet, await getSupplierQuote("BTC-USD"), { method: "GET" }) };
      }
      const prePersistence = await claimAndPrepare(12);
      const sentBeforePreparationRecovery = signedRequests;
      await db.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '91 seconds' WHERE id=$1",
        [prePersistence.id]);
      await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);
      assert.equal((await findOrder(prePersistence.id))?.status, "delivered");
      assert.equal(signedRequests, sentBeforePreparationRecovery + 1);
      assert.ok(!supplierTransactions.has(prePersistence.prepared.id), "A prepared but unpersisted transaction was never submitted.");

      const preSubmission = await claimAndPrepare(13);
      const sentBeforeCrash = signedRequests;
      assert.equal(await beginSupplierAttempt(preSubmission.id, preSubmission.prepared.id, "1000000", undefined, preSubmission.claim.claim), true);
      await db.query("UPDATE " + schema + ".taskroute_orders SET updated_at=now()-interval '121 seconds' WHERE id=$1",
        [preSubmission.id]);
      await recoverStaleFulfillment(seller);
      await Promise.all([runSupplierWorkerOnce(wallet), runSupplierWorkerOnce(wallet)]);
      const orphan = (await findOrder(preSubmission.id))!;
      assert.equal(orphan.status, "needs_review");
      assert.equal(orphan.supplier_tx, preSubmission.prepared.id);
      assert.equal(orphan.supplier_cost, "0");
      assert.equal(signedRequests, sentBeforeCrash);
      const [beforeSubmitReview] = await listSupplierReviews(seller, preSubmission.id);
      await reconcileSupplierReview(seller, beforeSubmitReview);
      assert.equal((await findOrder(preSubmission.id))?.supplier_tx, preSubmission.prepared.id,
        "Missing Mirror evidence cannot replace the stored intent.");
      assert.equal(signedRequests, sentBeforeCrash);

      malformed = true;
      const { id: malformedId } = await settled(14);
      await runSupplierWorkerOnce(wallet);
      malformed = false;
      const malformedOrder = (await findOrder(malformedId))!;
      assert.equal(malformedOrder.status, "needs_review");
      assert.equal(malformedOrder.result, null);
      assert.equal(malformedOrder.supplier_cost, "1000000");
      assert.ok(malformedOrder.supplier_tx);
      await runSupplierWorkerOnce(wallet);
      assert.equal(signedRequests, sentBeforeCrash + 1);

      // Abort the exact database write after a mock supplier returns a valid output.
      async function interruptedWrite(sequence: number, blockResult: boolean) {
        const { id } = await settled(sequence);
        const table = schema + (blockResult ? ".taskroute_supplier_attempts" : ".taskroute_orders");
        const changed = blockResult ? "NEW.validated_result IS DISTINCT FROM OLD.validated_result" : "NEW.supplier_cost > OLD.supplier_cost";
        await db.query("CREATE FUNCTION " + schema + ".reject_fixture_write() RETURNS trigger LANGUAGE plpgsql AS $$ " +
          "BEGIN RAISE EXCEPTION 'fixture write interrupted'; END $$");
        await db.query("CREATE TRIGGER reject_fixture_write BEFORE UPDATE ON " + table + " FOR EACH ROW WHEN (" + changed +
          ") EXECUTE FUNCTION " + schema + ".reject_fixture_write()");
        const sent = signedRequests;
        try {
          await runSupplierWorkerOnce(wallet);
        } finally {
          await db.query("DROP TRIGGER reject_fixture_write ON " + table);
          await db.query("DROP FUNCTION " + schema + ".reject_fixture_write()");
        }
        const pending = (await findOrder(id))!;
        assert.equal(pending.status, "needs_review");
        assert.ok(pending.supplier_tx && supplierTransactions.has(pending.supplier_tx));
        assert.equal(pending.supplier_cost, "0");
        const [review] = await listSupplierReviews(seller, id);
        assert.equal(await reconcileSupplierReview(seller, review), "confirmed-debit");
        const recovered = (await findOrder(id))!;
        assert.equal(recovered.supplier_tx, pending.supplier_tx);
        assert.equal(recovered.supplier_cost, "1000000");
        assert.equal(recovered.status, blockResult ? "needs_review" : "delivered");
        assert.equal(recovered.result !== null, !blockResult);
        await runSupplierWorkerOnce(wallet);
        assert.equal(signedRequests, sent + 1);
      }
      await interruptedWrite(15, true);
      await interruptedWrite(16, false);

      const otherSeller = "0.0.12342";
      const makeQuote = (seconds: number) => issueQuote({
        task: "Pruning fixture", pair: "BTC-USD", amount: "1500000", supplierBudget: "1000000",
        payTo: otherSeller, feePayer, deadlineAt: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + seconds * 1000),
      });
      const oldUnused = await makeQuote(-90_000);
      const oldPrepared = await makeQuote(-90_000);
      const recentExpired = await makeQuote(-60);
      await db.query("UPDATE " + schema + ".taskroute_orders SET treasury_method='evm' WHERE id=$1", [oldPrepared.id]);
      assert.equal(await pruneUnusedQuotes(otherSeller), 1);
      assert.equal(await findOrder(oldUnused.id), null);
      assert.ok(await findOrder(oldPrepared.id));
      assert.ok(await findOrder(recentExpired.id));

      await db.query("INSERT INTO " + schema + ".taskroute_orders " +
        "(id,task,pair,amount,supplier_budget,pay_to,fee_payer,deadline_at,expires_at) " +
        "SELECT id,'Capacity fixture','BTC-USD',1500000,1000000,$2,$3,now()+interval '2 minutes',now()+interval '1 minute' " +
        "FROM unnest($1::uuid[]) AS id", [Array.from({ length: 59 }, randomUUID), otherSeller, feePayer]);
      const competing = await Promise.allSettled([makeQuote(60), makeQuote(60)]);
      assert.equal(competing.filter(result => result.status === "fulfilled").length, 1);
      const rejected = competing.find(result => result.status === "rejected");
      assert.ok(rejected && rejected.reason instanceof QuoteCapacityReached);
    } finally {
      await db.query("DROP SCHEMA " + schema + " CASCADE");
      await db.end();
    }
  });
