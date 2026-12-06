import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { composedWorkId, scoutbookStepInput, type ComposedPaidStep } from "../lib/composed-work";
import { dependentTextCommitment } from "../server/composed-dependency";
import { buyerOrderView, claimRefundOrder, database, findOrder, issueQuote } from "../server/orders";
import { beginBriefPayment, claimBriefReconciliation, claimBriefStep, parkBriefStep, readBriefSteps,
  recoverExpiredBriefs, recordBriefSettlement, saveBriefOutput } from "../server/subcontracts";

const connection = process.env.TASKROUTE_TEST_DATABASE_URL;
const seller = "0.0.81231";
const source = "Open crypto contests and bounties\n\n1. Public contest\nListed deadline: 2026-12-20\nSource: https://earn.superteam.fun/listing/public-contest";
const summary = "A public contest is listed for December 20.";
const template = JSON.stringify({ kind: "summarize", sentences: 1 });
const steps = [
  { provider: "scoutbook", input: scoutbookStepInput, requestHash: null, budget: "5000000", label: "Validated shortlist" },
  { provider: "rhizo", inputSource: "prior_text", input: template, requestHash: dependentTextCommitment(template),
    budget: "8000000", label: "Short summary" },
] satisfies [ComposedPaidStep, ComposedPaidStep];

test("Scoutbook composition isolates queued work, observes the original debit, and only purchases the committed summary", { skip: !connection }, async () => {
  const admin = new Pool({ connectionString: connection });
  const schema = "scoutbook_store_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(connection!);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const old = process.env.DATABASE_URL;
  await admin.query("CREATE SCHEMA " + schema);
  process.env.DATABASE_URL = scoped.toString();
  try {
    const args = { task: "Find open crypto opportunities, then summarize the shortlist", pair: "COMPOSED", amount: "16000000",
      supplierBudget: "13000000", payTo: seller, feePayer: "0.0.7162784", supplierProvider: "scoutbook" as const,
      deadlineAt: new Date(Date.now() + 300_000), expiresAt: new Date(Date.now() + 180_000), composedSteps: steps };
    await assert.rejects(issueQuote({ ...args, composedSteps: [steps[1], steps[0]] }), /Invalid Scoutbook composition/);
    await assert.rejects(issueQuote({ ...args, composedSteps: [steps[0], { ...steps[1], inputSource: undefined }] }), /Invalid Scoutbook composition/);
    const order = await issueQuote(args);
    assert.equal(order.subcontract_kind, "composed_scoutbook");
    assert.equal(buyerOrderView(order).capabilityId, composedWorkId);
    assert.equal(await claimBriefStep(seller), null);

    const db = await database();
    await db.query("UPDATE taskroute_orders SET status='subcontract_paid', settlement_verified=true, buyer_account='0.0.81232', payment_tx='buyer-proof' WHERE id=$1", [order.id]);
    const first = await claimBriefStep(seller);
    assert(first);
    assert.equal(first.kind, "composed_scoutbook");
    assert.equal(first.provider, "scoutbook");
    assert.equal(first.input, scoutbookStepInput);
    assert.equal(first.dependent_request_hash, steps[1].requestHash);
    assert.equal(await beginBriefPayment({ ...first, dependent_request_hash: "b".repeat(64) }, seller, "first-invalid", "5000000"), false);
    assert.equal(await beginBriefPayment(first, seller, "first-supplier-proof", "5000000"), true);
    assert.equal(await beginBriefPayment(first, seller, "first-repeat", "5000000"), false);
    await saveBriefOutput(first, "first-supplier-proof", source);
    await parkBriefStep(first, "Waiting for indexed supplier evidence.");
    assert.equal((await findOrder(order.id))?.status, "needs_review");
    assert.equal(await claimBriefStep(seller), null);
    await db.query("UPDATE taskroute_orders SET updated_at=now()-interval '1 minute' WHERE id=$1", [order.id]);
    assert.equal(await claimRefundOrder(seller), null);
    const reconciliation = await claimBriefReconciliation(seller);
    assert.equal(reconciliation?.provider, "scoutbook");
    assert.equal(reconciliation?.transaction, "first-supplier-proof");
    await recordBriefSettlement(seller, order.id, "first-supplier-proof", true);

    const second = await claimBriefStep(seller);
    assert(second);
    assert.equal(second.provider, "rhizo");
    assert.equal(second.input_source, "prior_text");
    assert.equal(second.prior_text, source);
    assert.equal(await beginBriefPayment({ ...second, prior_text: "unverified text" }, seller, "second-invalid", "7000000"), false);
    assert.equal(await beginBriefPayment(second, seller, "second-over-budget", "8000001"), false);
    assert.equal(await beginBriefPayment(second, seller, "second-supplier-proof", "7000000"), true);
    await saveBriefOutput(second, "second-supplier-proof", summary);
    await recordBriefSettlement(seller, order.id, "second-supplier-proof", true);

    const saved = await findOrder(order.id);
    assert(saved);
    const view = buyerOrderView(saved);
    assert.equal(view.status, "delivered");
    assert.equal(saved.supplier_cost, "12000000");
    assert.equal(view.result?.scoutbookSourceText, source);
    assert.equal(view.result?.content, "Validated shortlist\n" + source + "\n\nShort summary\n" + summary);
    assert.deepEqual((await readBriefSteps(order.id)).map(step => [step.provider, step.transaction]), [
      ["scoutbook", "first-supplier-proof"], ["rhizo", "second-supplier-proof"],
    ]);

    const expired = await issueQuote({ ...args, deadlineAt: new Date(Date.now() - 30_000) });
    await db.query("UPDATE taskroute_orders SET status='subcontract_paid', settlement_verified=true WHERE id=$1", [expired.id]);
    await recoverExpiredBriefs(seller);
    assert.equal((await findOrder(expired.id))?.status, "needs_review");
    assert.equal(await claimBriefStep(seller), null);
  } finally {
    if (old === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = old;
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
