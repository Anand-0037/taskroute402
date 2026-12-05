import assert from "node:assert/strict";
import { test } from "node:test";
import { averageRefundLoss, quotePrice } from "../server/pricing";

test("sets quotes from delivery cost and a margin floor rather than a fixed markup", () => {
  assert.equal(quotePrice(1_000_000n, 0n), 1_500_000n);
  assert.equal(quotePrice(3_000_001n, 0n), 3_600_002n);
  assert.equal(quotePrice(3_000_001n, 100n), 3_600_102n);
  const previous = process.env.TASKROUTE_JOB_COST_TINYBARS;
  try {
    process.env.TASKROUTE_JOB_COST_TINYBARS = "250000";
    assert.equal(quotePrice(1_000_000n, 0n), 1_750_000n);
  } finally {
    if (previous === undefined) delete process.env.TASKROUTE_JOB_COST_TINYBARS;
    else process.env.TASKROUTE_JOB_COST_TINYBARS = previous;
  }
});

test("rounds refund costs up per settled order without adding buyer principal", () => {
  assert.equal(averageRefundLoss(0n, 0n), 0n);
  assert.equal(averageRefundLoss(1_240_000n, 3n), 413_334n);
});
