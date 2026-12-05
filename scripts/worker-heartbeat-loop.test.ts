import assert from "node:assert/strict";
import { test } from "node:test";
import { runWorkerHeartbeat } from "../server/worker-readiness";

test("the worker heartbeat remains live during a pending supplier operation", { timeout: 2000 }, async () => {
  const stop = new AbortController();
  let finished = false;
  const supplier = Promise.withResolvers<void>();
  const work = supplier.promise.then(() => { finished = true; });
  let pulses = 0;
  let failures = 0;
  await runWorkerHeartbeat(async () => {
    pulses++;
    assert.equal(finished, false);
    if (pulses === 1) throw Error("Transient heartbeat write failure");
    if (pulses === 3) stop.abort();
  }, stop.signal, 5, () => { failures++; });
  assert.equal(pulses, 3);
  assert.equal(failures, 1);
  supplier.resolve();
  await work;
});
