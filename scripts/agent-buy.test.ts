import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PrivateKey, Transaction, TransferTransaction } from "@hiero-ledger/sdk";

const run = promisify(execFile);
const cwd = process.cwd();
const loader = pathToFileURL(createRequire(resolve(cwd, "package.json")).resolve("tsx")).href;
const client = resolve(cwd, "scripts/agent-buy.ts");
const id = "00000000-0000-4000-8000-000000000001";
const accessToken = "a".repeat(43);

test("the agent reviews a discovered plan without quoting or starting checkout", async () => {
  const paths: string[] = [];
  const requests: object[] = [];
  const task = "How much is one Bitcoin trading for?";
  let planNetwork = "hedera:testnet";
  let remotePlan = false;
  let availability = "quote_required";
  const server = createServer(async (request, response) => {
    const path = request.url ?? "";
    paths.push(path);
    const json = (body: object) => response.setHeader("Content-Type", "application/json").end(JSON.stringify(body));
    if (path === "/llms.txt") return response.end("- [Capabilities API](/api/capabilities)\n");
    if (path === "/api/capabilities") return json({ network: "hedera:testnet", currency: "HBAR",
      planEndpoint: remotePlan ? "https://other.example/api/plan" : "/api/plan", quoteEndpoint: "/api/quote",
      capabilities: [{ id: "market-snapshot", requiresPayment: true, networks: ["hedera:testnet"], availability }] });
    if (path === "/api/plan") {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      return json({ kind: "proposed", source: "rules", plan: {
        version: 1, capabilityId: "market-snapshot", task: "Get a BTC/USD market snapshot", network: planNetwork,
        paid: true, objective: "BTC/USD snapshot", steps: [],
      } });
    }
    if (path === "/api/quote") {
      response.statusCode = 503;
      return json({ kind: "unavailable", message: "The approved supplier is unavailable. You have not been charged." });
    }
    response.statusCode = 404;
    return response.end();
  });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    const invoke = (...args: string[]) => run(process.execPath, ["--import", loader, client, "--url", origin, ...args],
      { env: { ...process.env, NODE_USE_ENV_PROXY: "0" }, timeout: 12000 });

    const { stdout } = await invoke("--plan", task);
    assert.equal(JSON.parse(stdout).plan.task, "Get a BTC/USD market snapshot");
    assert.deepEqual(paths, ["/llms.txt", "/api/capabilities", "/api/plan"]);
    assert.deepEqual(requests, [{ task, network: "hedera:testnet", allowExternal: false }]);
    await assert.rejects(invoke("--plan", "--pay", task), { stderr: /Review the plan/ });
    assert.equal(paths.length, 3);

    planNetwork = "hedera:mainnet";
    await assert.rejects(invoke("--plan", "--allow-external-planning", task), { stderr: /outside the selected network/ });
    assert.deepEqual(requests[1], { task, network: "hedera:testnet", allowExternal: true });

    remotePlan = true;
    await assert.rejects(invoke("--plan", task), { stderr: /outside this TaskRoute instance/ });
    assert.equal(requests.length, 2);

    await assert.rejects(invoke("--max-hbar", "0.05", "Get a BTC/USD market snapshot"),
      { stderr: /The approved supplier is unavailable. You have not been charged/ });
    availability = "preview_only";
    await assert.rejects(invoke("--max-hbar", "0.05", "--challenge", "Get a BTC/USD market snapshot"),
      { stderr: /capability is preview only/ });
    assert.equal(paths.filter(path => path === "/api/quote").length, 1);
    assert.ok(paths.every(path => !path.includes("checkout")));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("a free-form agent receives a network-specific shortlist without a wallet or checkout", async () => {
  const paths: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const task = "Make a short product video with captions.";
  const mainnetTask = "Make a short product video with captions on Hedera Mainnet.";
  let variant: "valid" | "wrong-network" | "injected-quote" | "unsafe-url" = "valid";
  const server = createServer(async (request, response) => {
    paths.push(request.url ?? "");
    const json = (value: object) => response.setHeader("Content-Type", "application/json").end(JSON.stringify(value));
    if (request.url === "/llms.txt") return response.end("- [Capabilities API](/api/capabilities)\n");
    if (request.url === "/api/capabilities") return json({
      network: "hedera:testnet", currency: "HBAR", quoteEndpoint: "/api/quote", capabilities: [],
    });
    if (request.url === "/api/quote") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body);
      requests.push(input);
      return json({ kind: "unavailable", message: "TaskRoute cannot fulfill this video request.",
        ...(variant === "injected-quote" && { quote: { id } }),
        supplierDiscovery: { network: variant === "wrong-network" ? "hedera:mainnet" : input.network,
          state: "available", partial: false, steps: [{ query: "video generation", offers: 1, listings: [
            { name: "Example service", endpoint: variant === "unsafe-url" ? "https://user@video.example.net/api" : "https://video.example.net/api",
              description: "Short video generation", price: "0.1 HBAR", source: "Fixture catalog" },
          ] }, { query: "transcription", offers: 0, listings: [] }] } });
    }
    response.statusCode = 404;
    return response.end();
  });

  try {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const invoke = (...args: string[]) => run(process.execPath, ["--import", loader, client,
      "--url", "http://127.0.0.1:" + address.port, ...args],
    { env: { ...process.env, NODE_USE_ENV_PROXY: "0" }, timeout: 12000 });

    const testnet = JSON.parse((await invoke(task)).stdout);
    assert.equal(testnet.kind, "unavailable");
    assert.equal(testnet.checkoutAvailable, false);
    assert.equal(testnet.supplierDiscovery.network, "hedera:testnet");
    assert.deepEqual(testnet.supplierDiscovery.steps.map((step: { offers: number }) => step.offers), [1, 0]);
    const mainnet = JSON.parse((await invoke(mainnetTask)).stdout);
    assert.equal(mainnet.supplierDiscovery.network, "hedera:mainnet");
    assert.equal(mainnet.supplierDiscovery.steps[0].listings[0].endpoint, "https://video.example.net/api");
    await invoke("--max-hbar", "0.05", task);
    assert.deepEqual(requests, [{ task, network: "hedera:testnet" }, { task: mainnetTask, network: "hedera:mainnet" },
      { task, network: "hedera:testnet", maxPrice: "0.05", deadline: "hour" }]);

    variant = "wrong-network";
    await assert.rejects(invoke(task), { stderr: /shortlist did not match the selected network/ });
    variant = "injected-quote";
    await assert.rejects(invoke(task), { stderr: /result did not match the selected network or its response contract/ });
    variant = "unsafe-url";
    await assert.rejects(invoke(task), { stderr: /shortlist did not match the selected network or its response contract/ });
    assert.equal(paths.length, 18);
    assert.ok(paths.every(path => ["/llms.txt", "/api/capabilities", "/api/quote"].includes(path)));
  } finally {
    await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  }
});

test("the buyer rejects a changed seller and replays the exact saved payment after an interruption", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "taskroute-agent-test-"));
  const signatures: string[] = [];
  const requested: string[] = [];
  const checkout = "/api/checkout/" + id;
  let origin = "";
  let recipient = "0.0.2004";
  let settled = false;
  let rejectSignature = false;

  const server = createServer((request, response) => {
    const path = request.url ?? "";
    requested.push(path);
    const json = (body: object) => response.setHeader("Content-Type", "application/json").end(JSON.stringify(body));
    switch (path) {
      case "/llms.txt":
        return response.end("- [Capabilities API](/api/capabilities): Approved capabilities.\n");
      case "/api/capabilities":
        return json({ network: "hedera:testnet", currency: "HBAR", quoteEndpoint: "/api/quote", capabilities: [{ id: "market-snapshot" }] });
      case "/api/quote":
        return json({ kind: "matched", capability: "ETH-USD market snapshot", quote: { id, amount: "0.02", currency: "HBAR", network: "hedera:testnet",
          expiresAt: new Date(Date.now() + 60_000).toISOString(), checkoutPath: checkout } });
      case checkout: {
        const signature = request.headers["payment-signature"];
        if (typeof signature === "string") {
          if (rejectSignature) {
            response.statusCode = 422;
            return json({ message: "Payment verification failed", paymentState: "not-submitted" });
          }
          signatures.push(signature);
          settled = true;
          if (signatures.length === 1) return response.destroy();
          return json({ orderId: id, status: "paid", accessToken });
        }
        response.statusCode = 402;
        response.setHeader("PAYMENT-REQUIRED", Buffer.from(JSON.stringify({
          x402Version: 2, resource: { url: origin + checkout },
          accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "2000000", payTo: recipient,
            maxTimeoutSeconds: 120, extra: { feePayer: "0.0.2003", assetTransferMethod: "cryptoTransfer" } }],
        })).toString("base64"));
        return response.end();
      }
      case "/api/orders/" + id:
        if (request.headers.authorization === "Bearer " + accessToken && settled) {
          return json({ id, status: "delivered", result: { kind: "text", content: "Fixture market snapshot" } });
        }
        break;
    }
    response.statusCode = 404;
    return response.end();
  });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = "http://127.0.0.1:" + address.port;
    const env = { ...process.env, NODE_USE_ENV_PROXY: "0", HEDERA_BUYER_ACCOUNT_ID: "0.0.2001",
      HEDERA_SELLER_ACCOUNT_ID: "0.0.2002", HEDERA_X402_FEE_PAYER_ACCOUNT_ID: "0.0.2003",
      HEDERA_BUYER_PRIVATE_KEY: PrivateKey.generateED25519().toStringDer() };
    const args = ["--url", origin, "--max-hbar", "0.02", "Get a current ETH/USD market snapshot"];
    const buy = (extra: string[]) => run(process.execPath, ["--import", loader, client, ...args, ...extra],
      { env, cwd: directory, timeout: 12000 });

    await buy([]);
    assert.deepEqual(requested, ["/llms.txt", "/api/capabilities", "/api/quote"]);
    const paid = ["--pay", "--payment-file", "one-payment.json"];
    await assert.rejects(buy(paid), { stderr: /Hedera checkout accounts changed/ });
    assert.equal(signatures.length, 0);
    await assert.rejects(stat(resolve(directory, "one-payment.json")), { code: "ENOENT" });

    recipient = "0.0.2002";
    rejectSignature = true;
    await assert.rejects(buy(["--pay", "--payment-file", "not-submitted.json"]), { stderr: /not submitted.*fresh quote/ });
    assert.ok((await stat(resolve(directory, "not-submitted.json"))).isFile());
    rejectSignature = false;

    await assert.rejects(buy(paid), { stderr: /Payment was not confirmed/ });
    const attempt = JSON.parse(await readFile(resolve(directory, "one-payment.json"), "utf8"));
    assert.equal(attempt.signature, signatures[0]);
    const payment = JSON.parse(Buffer.from(attempt.signature, "base64").toString("utf8"));
    const transaction = Transaction.fromBytes(Buffer.from(payment.payload.transaction, "base64"));
    assert.ok(transaction instanceof TransferTransaction);
    assert.equal(transaction.transactionMemo, "taskroute:" + id);
    assert.deepEqual(transaction.hbarTransfersList.map(({ accountId, amount }) => [accountId.toString(), amount.toTinybars().toString()]),
      [["0.0.2001", "-2000000"], ["0.0.2002", "2000000"]]);

    requested.length = 0;
    const result = await buy(paid);
    assert.match(result.stdout, /Fixture market snapshot/);
    assert.deepEqual(requested, [checkout, "/api/orders/" + id]);
    assert.equal(signatures.length, 2);
    assert.equal(signatures[0], signatures[1]);
    const receipt = JSON.parse(await readFile(resolve(directory, ".local/order-" + id + ".json"), "utf8"));
    assert.equal(receipt.origin, origin);
    assert.doesNotMatch(result.stdout, new RegExp(accessToken));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});


test("the agent rejects a different paid capability and preserves both subcontract payments on receipt", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "taskroute-brief-client-test-"));
  const calls: string[] = [];
  const orderPath = "/api/orders/" + id;
  const checkout = "/api/checkout/" + id;
  let origin = "";
  let duplicateDebit = false;
  let conditionalOutcome: string | undefined;
  let previewOnly = false;
  const first = "0.0.2003-1796400000-000000001";
  const second = "0.0.2003-1796400000-000000002";
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    calls.push(path);
    const json = (body: object) => response.setHeader("Content-Type", "application/json").end(JSON.stringify(body));
    if (path === "/llms.txt") return response.end("- [Capabilities API](/api/capabilities)\n");
    if (path === "/api/capabilities") return json({ network: "hedera:testnet", currency: "HBAR",
      quoteEndpoint: "/api/quote", capabilities: [{ id: "market-brief" }] });
    if (path === "/api/quote" && previewOnly) return json({ kind: "matched", capabilityId: "market-brief",
      estimatedTotal: "0.108", message: "Quote preview only. The fulfillment worker is unavailable." });
    if (path === "/api/quote") return json({ kind: "matched", capabilityId: "market-snapshot",
      capability: "BTC-USD market snapshot", quote: { id, amount: "0.015", checkoutPath: checkout, currency: "HBAR",
        network: "hedera:testnet", expiresAt: new Date(Date.now() + 60_000).toISOString() } });
    if (path === orderPath && request.headers.authorization === "Bearer " + accessToken) {
      if (conditionalOutcome) {
        const time = "2026-12-04T18:00:04.000Z";
        return json({ id, status: "delivered", capabilityId: "conditional-market-verification",
          result: { kind: "text", content: "Review the missing source time" }, supplierTransaction: first,
          conditionalReceipt: {
            policy: { direction: "below", thresholdUsd: "50000" }, branch: "purchase", spendStatus: "purchased",
            outcome: conditionalOutcome, maximumSupplierTinybars: "1000000", actualSupplierTinybars: "1000000", unusedSupplierTinybars: "0",
            primary: { source: "Kraken BTC/USD spot trade", priceUsd: "49990", observedAt: time, retrievedAt: time },
            confirmation: { source: "Oracle7 (Coinbase)", priceUsd: "49980", observedAt: null, retrievedAt: time },
          } });
      }
      return json({ id, capabilityId: "market-brief", status: "delivered", result: { kind: "text", content: "Market brief fixture" },
        subcontractSteps: [
          { position: 1, status: "confirmed", amount: "1000000", budget: "1000000", transaction: first },
          { position: 2, status: "confirmed", amount: "7000000", budget: "8000000", transaction: duplicateDebit ? first : second },
        ] });
    }
    response.statusCode = 404;
    return response.end();
  });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = "http://127.0.0.1:" + address.port;
    const invoke = (...args: string[]) => run(process.execPath, ["--import", loader, client, "--url", origin, ...args],
      { env: { ...process.env, NODE_USE_ENV_PROXY: "0", HEDERA_BUYER_ACCOUNT_ID: "0.0.2001" }, cwd: directory, timeout: 12000 });
    await assert.rejects(invoke("--capability", "market-brief", "--max-hbar", "0.2", "--challenge", "Get a BTC/USD market brief"),
      { stderr: /does not match the requested capability/ });
    assert.deepEqual(calls, ["/llms.txt", "/api/capabilities", "/api/quote"]);

    previewOnly = true;
    const brief = ["--capability", "market-brief", "--max-hbar", "0.2", "Get a BTC/USD market brief"];
    const preview = JSON.parse((await invoke(...brief)).stdout);
    assert.equal(preview.checkoutAvailable, false);
    assert.equal(preview.estimatedTotal, "0.108");
    await assert.rejects(invoke(...brief, "--challenge"), { stderr: /fulfillment worker is unavailable/ });
    assert.ok(calls.every(path => path !== checkout), "A preview cannot start checkout");

    const receiptPath = resolve(directory, "receipt.json");
    await writeFile(receiptPath, JSON.stringify({ version: 1, network: "hedera:testnet", origin, orderId: id, accessToken }));
    const receipt = JSON.parse((await invoke("--receipt", receiptPath)).stdout);
    assert.deepEqual(receipt.subcontractSteps.map((step: { transaction: string }) => step.transaction), [first, second]);
    duplicateDebit = true;
    await assert.rejects(invoke("--receipt", receiptPath), { stderr: /missing distinct confirmed supplier payments/ });
    conditionalOutcome = "hold-for-review";
    await assert.rejects(invoke("--receipt", receiptPath), { stderr: /no saved buyer threshold/ });
    const conditionalRequest = "Check if BTC/USD is below $50,000 and buy confirmation only if Kraken meets the condition.";
    const recovered = ["--receipt", receiptPath, "--expected-condition", conditionalRequest];
    const review = JSON.parse((await invoke(...recovered)).stdout);
    assert.equal(review.conditionalReceipt.outcome, "hold-for-review");
    assert.equal(review.supplierTransaction, first);
    conditionalOutcome = "both-reported-trigger";
    await assert.rejects(invoke(...recovered), { stderr: /does not match its confirmed supplier spend and market evidence/ });

  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("conditional checkout pins the requested rule before signing and across payment and receipt recovery", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "taskroute-conditional-client-test-"));
  const capability = "conditional-market-verification";
  const task = "Check if BTC/USD is below $45,000 and buy confirmation only if Kraken meets the condition.";
  const checkout = "/api/checkout/" + id;
  const paths: string[] = [];
  const signatures: string[] = [];
  let origin = "";
  let quotedThreshold = "42000";
  let deliveredThreshold = "42000";
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    paths.push(path);
    const json = (body: object) => response.setHeader("Content-Type", "application/json").end(JSON.stringify(body));
    if (path === "/llms.txt") return response.end("- [Capabilities API](/api/capabilities)\n");
    if (path === "/api/capabilities") return json({ network: "hedera:testnet", currency: "HBAR", quoteEndpoint: "/api/quote",
      capabilities: [{ id: capability }] });
    if (path === "/api/quote") return json({ kind: "matched", capabilityId: capability,
      conditionalPolicy: { direction: "below", thresholdUsd: quotedThreshold },
      quote: { id, amount: "0.02", currency: "HBAR", network: "hedera:testnet",
        expiresAt: new Date(Date.now() + 60_000).toISOString(), checkoutPath: checkout } });
    if (path === checkout) {
      const signature = request.headers["payment-signature"];
      if (typeof signature === "string") {
        signatures.push(signature);
        if (signatures.length === 1) return response.destroy();
        return json({ orderId: id, status: "paid", accessToken });
      }
      response.statusCode = 402;
      response.setHeader("PAYMENT-REQUIRED", Buffer.from(JSON.stringify({
        x402Version: 2, resource: { url: origin + checkout },
        accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "2000000", payTo: "0.0.2002",
          maxTimeoutSeconds: 120, extra: { feePayer: "0.0.2003", assetTransferMethod: "cryptoTransfer" } }],
      })).toString("base64"));
      return response.end();
    }
    if (path === "/api/orders/" + id && request.headers.authorization === "Bearer " + accessToken) {
      const observedAt = "2026-12-04T18:00:04.000Z";
      const bought = deliveredThreshold === "45000";
      return json({ id, status: "delivered", capabilityId: capability, result: { kind: "text", content: "Conditional fixture" },
        supplierTransaction: bought ? "0.0.2003-1796400000-000000001" : undefined,
        conditionalReceipt: { policy: { direction: "below", thresholdUsd: deliveredThreshold },
          branch: bought ? "purchase" : "skip", spendStatus: bought ? "purchased" : "skipped",
          outcome: bought ? "hold-for-review" : "no-trigger", maximumSupplierTinybars: "1000000",
          actualSupplierTinybars: bought ? "1000000" : "0", unusedSupplierTinybars: bought ? "0" : "1000000",
          primary: { source: "Kraken BTC/USD spot trade", priceUsd: "43247.70", observedAt, retrievedAt: observedAt },
          confirmation: bought ? { source: "Oracle7 (Coinbase)", priceUsd: "43000", observedAt: null,
            retrievedAt: observedAt } : undefined } });
    }
    response.statusCode = 404;
    return response.end();
  });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = "http://127.0.0.1:" + address.port;
    const env = { ...process.env, NODE_USE_ENV_PROXY: "0", HEDERA_BUYER_ACCOUNT_ID: "0.0.2001",
      HEDERA_SELLER_ACCOUNT_ID: "0.0.2002", HEDERA_X402_FEE_PAYER_ACCOUNT_ID: "0.0.2003",
      HEDERA_BUYER_PRIVATE_KEY: PrivateKey.generateED25519().toStringDer() };
    const invoke = (...args: string[]) => run(process.execPath, ["--import", loader, client, "--url", origin, ...args],
      { env, cwd: directory, timeout: 12000 });
    const buy = ["--capability", capability, "--max-hbar", "0.02", "--pay", "--payment-file", "payment.json", task];
    await assert.rejects(invoke(...buy), { stderr: /quote does not match the buyer's original threshold/ });
    assert.ok(!paths.includes(checkout));
    assert.equal(signatures.length, 0);
    await assert.rejects(stat(resolve(directory, "payment.json")), { code: "ENOENT" });

    quotedThreshold = "45000.00";
    await assert.rejects(invoke(...buy), { stderr: /Payment was not confirmed/ });
    const saved = JSON.parse(await readFile(resolve(directory, "payment.json"), "utf8"));
    assert.deepEqual(saved.conditionalPolicy, { direction: "below", thresholdUsd: "45000" });
    await assert.rejects(invoke(...buy), { stderr: /receipt does not match the buyer's original threshold/ });
    assert.deepEqual(signatures, [saved.signature, saved.signature]);
    const receiptPath = resolve(directory, ".local/order-" + id + ".json");
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    assert.deepEqual(receipt.conditionalPolicy, saved.conditionalPolicy);
    await assert.rejects(invoke("--receipt", receiptPath), { stderr: /receipt does not match the buyer's original threshold/ });
    deliveredThreshold = "45000";
    const replay = JSON.parse((await invoke("--receipt", receiptPath)).stdout);
    assert.equal(replay.conditionalReceipt.outcome, "hold-for-review");
    assert.equal(signatures.length, 2);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("the buyer outputs free catalog and exchange-rate results without a budget or checkout", async () => {
  const requests: string[] = [];
  const quoteInputs: Array<Record<string, unknown>> = [];
  let sendUnexpectedQuote = false;
  const networkRateSource = "https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate";
  const server = createServer(async (request, response) => {
    const path = request.url ?? "";
    requests.push(path);
    const json = (body: object) => response.setHeader("Content-Type", "application/json").end(JSON.stringify(body));
    if (path === "/llms.txt") return response.end("- [Capabilities API](/api/capabilities): Approved capabilities.\n");
    if (path === "/api/capabilities") return json({
      network: "hedera:testnet", currency: "HBAR", quoteEndpoint: "/api/quote",
      capabilities: ["market-snapshot", "x402-directory", "network-exchange-rate"].map(id => ({
        id, networks: id === "market-snapshot" ? ["hedera:testnet"] : ["hedera:testnet", "hedera:mainnet"],
      })),
    });
    if (path === "/api/quote") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      quoteInputs.push(input);
      if (sendUnexpectedQuote) return json({ kind: "matched", network: input.network, quote: { id } });
      const base = { network: input.network, message: "Free local fixture" };
      if (input.task.includes("exchange rate")) return json({
        ...base, kind: "exchange-rate", usdPerHbar: "0.04500000", source: networkRateSource,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      if (input.task.includes("CSV")) return json({
        ...base, kind: "catalog", csv: "endpoint,method\r\nhttps://example.org/,GET\r\n", offers: 1,
      });
      return json({ ...base, kind: "catalog-search", query: "inference", listings: [{ endpoint: "https://example.org/" }] });
    }
    response.statusCode = 404;
    response.end();
  });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    const cli = (capability: string, task: string, ...extra: string[]) =>
      run(process.execPath, ["--import", loader, client, "--url", origin, "--capability", capability, ...extra, task],
        { env: { ...process.env, NODE_USE_ENV_PROXY: "0" }, timeout: 12000 });

    const searchTask = "Find x402 inference suppliers";
    const searched = JSON.parse((await cli("x402-directory", searchTask)).stdout);
    assert.equal(searched.kind, "catalog-search");
    assert.equal(searched.capability, "x402-directory");
    assert.equal(searched.listings[0].endpoint, "https://example.org/");

    const csvTask = "Export Hedera x402 directory as CSV";
    const exported = JSON.parse((await cli("x402-directory", csvTask, "--network", "hedera:mainnet")).stdout);
    assert.equal(exported.kind, "catalog");
    assert.equal(exported.network, "hedera:mainnet");
    assert.match(exported.csv, /https:\/\/example\.org/);

    const rateTask = "Show the Hedera network exchange rate";
    const rate = JSON.parse((await cli("network-exchange-rate", rateTask, "--network", "hedera:mainnet")).stdout);
    assert.equal(rate.kind, "exchange-rate");
    assert.equal(rate.usdPerHbar, "0.04500000");
    assert.equal(rate.source, networkRateSource);
    assert.deepEqual(quoteInputs, [
      { task: searchTask, network: "hedera:testnet" },
      { task: csvTask, network: "hedera:mainnet" },
      { task: rateTask, network: "hedera:mainnet" },
    ]);
    assert.equal(requests.length, 9);

    await assert.rejects(cli("x402-directory", searchTask, "--pay"), { stderr: /Free discovery/ });
    await assert.rejects(cli("network-exchange-rate", rateTask, "--challenge"), { stderr: /Free discovery/ });
    assert.equal(requests.length, 9);

    sendUnexpectedQuote = true;
    await assert.rejects(cli("x402-directory", searchTask), { stderr: /requested free result/ });
    assert.equal(requests.length, 12);
    assert.ok(requests.every(path => !path.startsWith("/api/checkout/")));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("the agent infers combined lookups from one task and makes no checkout call", async () => {
  const network = "hedera:mainnet";
  const first = "Show the Hedera network fee conversion";
  const second = "export the x402 directory as CSV";
  const task = first + " and " + second;
  const paths: string[] = [];
  let mixedNetwork = false;
  const server = createServer(async (request, response) => {
    paths.push(request.url ?? "");
    const json = (value: object) => response.setHeader("Content-Type", "application/json").end(JSON.stringify(value));
    if (request.url === "/llms.txt") return response.end("- [Capabilities API](/api/capabilities)\n");
    if (request.url === "/api/capabilities") return json({
      network: "hedera:testnet", currency: "HBAR", quoteEndpoint: "/api/quote", capabilities: [],
      lookupComposition: { id: "combined-lookups", networks: [network], requiresPayment: false, maximumSteps: 4 },
    });
    if (request.url === "/api/quote") {
      let body = "";
      for await (const part of request) body += part;
      assert.deepEqual(JSON.parse(body), { task, network });
      return json({ kind: "combined", complete: true, network, results: [
        { task: first, result: { kind: "exchange-rate", network, usdPerHbar: "0.05" } },
        { task: second, result: { kind: "catalog", network: mixedNetwork ? "hedera:testnet" : network, csv: "endpoint,network" } },
      ] });
    }
    response.statusCode = 404;
    return response.end();
  });

  try {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const invoke = (...args: string[]) => run(process.execPath, ["--import", loader, client,
      "--url", "http://127.0.0.1:" + address.port, "--network", network, ...args, task],
    { env: { ...process.env, NODE_USE_ENV_PROXY: "0" }, timeout: 12000 });
    assert.equal(JSON.parse((await invoke()).stdout).results.length, 2);
    await assert.rejects(invoke("--pay"), { stderr: /Free discovery does not use --pay/ });
    assert.deepEqual(paths, ["/llms.txt", "/api/capabilities", "/api/quote"]);
    mixedNetwork = true;
    await assert.rejects(invoke(), { stderr: /did not return the requested combined results/ });
    assert.ok(paths.every(path => !path.includes("/api/checkout")));
  } finally {
    await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  }
});
