import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReleasePreflightArgs, runReleasePreflight } from "./release-preflight";
import { workerProtocolVersion } from "../server/worker-readiness";

const origin = "https://taskroute.example.com";
const sha = "a".repeat(40);
const alternate = "b".repeat(40);
const now = Date.parse("2026-12-06T10:00:00Z");
const network = "hedera:testnet";
const oneNetwork = { testnet: true, mainnet: false };
const paid = { requiresPayment: true, networks: [network], availability: "quote_required" };

function fixture() {
  return {
    readiness: {
      version: sha,
      databaseReady: true,
      dependencies: { database: "reachable", worker: "ready", sellerReserve: "sufficient", facilitator: "ready" },
      workerReady: { testnet: true, mainnet: false },
      workerLive: { testnet: true, mainnet: false },
      workerHeartbeatAt: { testnet: new Date(now - 5_000).toISOString(), mainnet: null },
      workerQueueProgressAt: { testnet: new Date(now - 9_000).toISOString(), mainnet: null },
      checkoutAvailable: { ...oneNetwork }, rhizoCheckoutAvailable: { ...oneNetwork },
      conditionalCheckoutAvailable: { ...oneNetwork }, composedCheckoutAvailable: { ...oneNetwork },
      mixedCheckoutAvailable: { ...oneNetwork }, scoutbookCheckoutAvailable: { ...oneNetwork },
      testnetCheckoutBlocker: null as string | null,
      release: {
        webSha: sha, checkoutSha: sha, requiredWorkerProtocol: workerProtocolVersion,
        checkoutWorkerProtocol: workerProtocolVersion, workerProtocols: [workerProtocolVersion],
        acceptingWorkerShas: [sha],
      },
    },
    capabilities: {
      network, currency: "HBAR", quoteEndpoint: "/api/quote",
      capabilities: [
        { ...paid, id: "market-snapshot" }, { ...paid, id: "rhizo-chat" }, { ...paid, id: "crypto-opportunities" },
      ],
      paidComposition: { ...paid, availability: "checkout_ready", id: "composed-work", dependentScoutbookOperation: "summarize", maximumSteps: 2 },
    },
    quote: {
      kind: "matched", capabilityId: "composed-work", network, supplier: "Scoutbook and Rhizo",
      estimatedTotal: "0.156", work: { steps: ["Purchase Scoutbook feed", "Summarize confirmed opportunities"] },
    },
  };
}
type Fixture = ReturnType<typeof fixture>;
type Endpoint = keyof Fixture;

function transport(state: Fixture, quoteResponse?: () => Response) {
  const calls: { path: string; method?: string; body: unknown }[] = [];
  const request: typeof fetch = async (resource, init) => {
    assert.ok(resource instanceof URL);
    assert.equal(resource.origin, origin);
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    const headers = new Headers(init?.headers);
    for (const name of ["authorization", "cookie", "payment-signature", "x-payment"]) {
      assert.equal(headers.has(name), false);
    }
    assert.ok(init?.signal);
    const path = resource.pathname;
    calls.push({ path, method: init.method, body: init.body ? JSON.parse(init.body as string) : null });
    if (path === "/api/quote" && quoteResponse) return quoteResponse();
    const key = path.slice("/api/".length) as Endpoint;
    return Response.json(state[key]);
  };
  return { request, calls };
}

test("preflight is pinned to a single explicit release and submits one budgetless request on the same origin", async () => {
  const { request, calls } = transport(fixture());
  const report = await runReleasePreflight(parseReleasePreflightArgs(["--url", origin, "--commit", sha]), request, () => now);
  assert.equal(report.ready, true, JSON.stringify(report));
  assert.equal(report.commit, sha);
  assert.equal(report.commitSource, "pinned");
  assert.equal(report.previewEstimateHbar, "0.156");
  assert.match(report.scope, /Paid checkout and delivery were not exercised/);
  assert.deepEqual(calls, [
    { path: "/api/readiness", method: "GET", body: null },
    { path: "/api/capabilities", method: "GET", body: null },
    { path: "/api/quote", method: "POST", body: {
      task: "Find open crypto contests and bounties, then summarize the shortlist in two sentences", network,
    } },
  ]);
});

test("snapshot mode can pass with Scoutbook disabled and records an observed commit", async () => {
  const state = fixture();
  state.readiness.scoutbookCheckoutAvailable.testnet = false;
  state.capabilities.capabilities = state.capabilities.capabilities.filter(capability => capability.id !== "crypto-opportunities");
  state.quote.capabilityId = "market-snapshot";
  state.quote.supplier = "Vouch";
  const { request, calls } = transport(state);
  const report = await runReleasePreflight(parseReleasePreflightArgs(["--url", origin, "--flow", "snapshot"]), request, () => now);
  assert.equal(report.ready, true, JSON.stringify(report));
  assert.equal(report.commit, sha);
  assert.equal(report.commitSource, "observed");
  assert.deepEqual(calls[2].body, { task: "Get a current BTC/USD market snapshot", network });
});

test("preflight rejects release drift, incomplete heartbeat, unavailable composition and enabled mainnet", async () => {
  const cases: [string, (state: Fixture) => void, RegExp][] = [
    ["checkout revision", state => { state.readiness.release.checkoutSha = alternate; }, /same full release commit/],
    ["worker revision", state => { state.readiness.release.acceptingWorkerShas = [sha, alternate]; }, /same full release commit/],
    ["missing worker revision", state => { state.readiness.release.acceptingWorkerShas = []; }, /same full release commit/],
    ["old worker protocol", state => { state.readiness.release.workerProtocols.push(workerProtocolVersion - 1); }, /worker protocol/],
    ["old web contract", state => {
      state.readiness.release.requiredWorkerProtocol = workerProtocolVersion - 1;
      Reflect.deleteProperty(state.readiness, "scoutbookCheckoutAvailable");
    }, /different worker protocol/],
    ["stalled queue", state => { state.readiness.workerQueueProgressAt.testnet = "2026-12-06T09:50:00Z"; }, /queue progress/],
    ["disabled Scoutbook", state => { state.readiness.scoutbookCheckoutAvailable.testnet = false; }, /composition/],
    ["enabled mainnet", state => { state.readiness.checkoutAvailable.mainnet = true; }, /disabled on Mainnet/],
  ];
  for (const [label, mutate, detail] of cases) {
    const state = fixture();
    mutate(state);
    const result = await runReleasePreflight(parseReleasePreflightArgs(["--url", origin]), transport(state).request, () => now);
    assert.equal(result.ready, false, label);
    assert.equal(result.checks[0].passed, false, label);
    assert.match(result.checks[0].detail, detail, label);
  }
});

test("a missing hosted commit or worker SHA cannot inherit this process's environment", async () => {
  const previous = process.env.TASKROUTE_BUILD_SHA;
  process.env.TASKROUTE_BUILD_SHA = sha;
  try {
    for (const field of ["webSha", "checkoutSha", "acceptingWorkerShas"] as const) {
      const state = fixture();
      Reflect.deleteProperty(state.readiness.release, field);
      const result = await runReleasePreflight(parseReleasePreflightArgs(["--url", origin, "--commit", sha]),
        transport(state).request, () => now);
      assert.equal(result.ready, false, field);
      assert.match(result.checks[0].detail, /same full release commit/, field);
    }
  } finally {
    if (previous === undefined) delete process.env.TASKROUTE_BUILD_SHA;
    else process.env.TASKROUTE_BUILD_SHA = previous;
  }
});

test("preflight holds catalog disagreement, wrong-flow preview and every payment-shaped preview", async () => {
  const options = parseReleasePreflightArgs(["--url", origin]);
  const state = fixture();
  state.capabilities.paidComposition.availability = "preview_only";
  state.quote.capabilityId = "market-snapshot";
  const divergent = await runReleasePreflight(options, transport(state).request, () => now);
  assert.deepEqual(divergent.checks.map(check => check.passed), [true, false, false]);
  const staleLabel = fixture();
  staleLabel.capabilities.capabilities[1].availability = "checkout_ready";
  const mislabeled = await runReleasePreflight(options, transport(staleLabel).request, () => now);
  assert.equal(mislabeled.checks[1].passed, false);
  for (const produce of [
    () => new Response(null, { status: 402 }),
    () => Response.json(fixture().quote, { headers: { "PAYMENT-REQUIRED": "redacted" } }),
    () => Response.json({ ...fixture().quote, quote: { id: "redacted", checkoutPath: "/api/checkout/redacted" } }),
    () => Response.json({ ...fixture().quote, work: { steps: [], orderId: "redacted" } }),
  ]) {
    const report = await runReleasePreflight(options, transport(fixture(), produce).request, () => now);
    assert.deepEqual(report.checks.map(check => check.passed), [true, true, false]);
    assert.match(report.checks[2].detail, /payment/);
    assert.equal(report.previewEstimateHbar, null);
    assert.doesNotMatch(JSON.stringify(report), /redacted/);
  }
});

test("preflight takes only a bare origin, a full commit, and one supported flow", () => {
  for (const value of ["http://example.com", "https://buyer:secret@example.com", "https://example.com/path",
    "https://example.com/?search=x", "https://example.com/#", "file:///c:/tmp"]) {
    assert.throws(() => parseReleasePreflightArgs(["--url", value]), /origin/);
  }
  assert.throws(() => parseReleasePreflightArgs(["--url", origin, "--flow", "invalid"]), /--flow/);
  assert.throws(() => parseReleasePreflightArgs(["--url", origin, "--commit", "a1bcdef"]), /40-character/);
  assert.throws(() => parseReleasePreflightArgs(["--url", origin, "--url", origin]), /one value/);
  const local = parseReleasePreflightArgs(["--url", "http://127.0.0.1:4323/", "--commit", sha.toUpperCase()]);
  assert.equal(local.origin, "http://127.0.0.1:4323");
  assert.equal(local.commit, sha);
});

test("paused preflight verifies the cutover without requiring a payable quote", async () => {
  const state = fixture();
  state.readiness.dependencies.sellerReserve = "not_checked";
  state.readiness.dependencies.facilitator = "not_checked";
  state.readiness.checkoutAvailable.testnet = false;
  state.readiness.testnetCheckoutBlocker = "paused";
  for (const flag of ["rhizoCheckoutAvailable", "conditionalCheckoutAvailable", "composedCheckoutAvailable",
    "mixedCheckoutAvailable", "scoutbookCheckoutAvailable"] as const) state.readiness[flag].testnet = false;
  for (const item of state.capabilities.capabilities) item.availability = "preview_only";
  state.capabilities.paidComposition.availability = "preview_only";
  state.quote.capabilityId = "market-snapshot";
  state.quote.supplier = "Oracle7";
  const { request } = transport(state);
  const report = await runReleasePreflight(parseReleasePreflightArgs([
    "--url", origin, "--commit", sha, "--flow", "snapshot", "--phase", "paused",
  ]), request, () => now);
  assert.equal(report.ready, true, JSON.stringify(report));
  assert.match(report.scope, /Paused intake/);
  assert.equal(report.previewEstimateHbar, "0.156");
  state.readiness.release.workerProtocols.push(workerProtocolVersion - 1);
  const stale = await runReleasePreflight(parseReleasePreflightArgs([
    "--url", origin, "--commit", sha, "--flow", "snapshot", "--phase", "paused",
  ]), transport(state).request, () => now);
  assert.equal(stale.ready, false);
  assert.match(stale.checks[0].detail, /worker protocol/);
});

test("paused preflight rejects an open checkout and active preflight rejects a paused one", async () => {
  const state = fixture();
  const paused = parseReleasePreflightArgs(["--url", origin, "--phase", "paused", "--flow", "snapshot"]);
  assert.match((await runReleasePreflight(paused, transport(state).request, () => now)).checks[0].detail, /not confirmed paused/);
  state.readiness.dependencies.sellerReserve = "not_checked";
  state.readiness.dependencies.facilitator = "not_checked";
  state.readiness.checkoutAvailable.testnet = false;
  state.readiness.testnetCheckoutBlocker = "paused";
  const active = parseReleasePreflightArgs(["--url", origin, "--flow", "snapshot"]);
  assert.match((await runReleasePreflight(active, transport(state).request, () => now)).checks[0].detail, /paused/);
  assert.throws(() => parseReleasePreflightArgs(["--url", origin, "--phase", "unknown"]), /--phase/);
});
