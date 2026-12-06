import { expect, test } from "@playwright/test";

for (const size of [{ width: 390, height: 844 }, { width: 1366, height: 900 }]) {
  test("buyer can clarify, preview and open a saved receipt at " + size.width + "px", async ({ page, baseURL }) => {
    await page.setViewportSize(size);
    const id = "178cc039-75ea-4172-be8f-00e70f062997";
    const token = "x".repeat(43);
    let checks = 0;
    // Keep real HTTP handlers for initial clarification; isolate the supplier and wallet states below.
    await page.route("**/api/quote", async route => {
      if (route.request().postDataJSON()?.task !== "Get a current BTC/USD market snapshot") return route.continue();
      checks++;
      expect(route.request().postDataJSON().maxPrice).toBeUndefined();
      await route.fulfill({ json: {
        kind: "matched", capability: "BTC-USD market snapshot", estimatedTotal: "0.015",
        work: { deliverable: "BTC/USD snapshot with source and retrieval time", steps: [] },
        message: "Quote preview only. Checkout is unavailable in this test.",
      } });
    });
    await page.route("**/api/orders/" + id, async route => {
      expect(route.request().headers().authorization).toBe("Bearer " + token);
      await route.fulfill({ json: { id, status: "delivered", result: { kind: "text", content: "Saved browser test result." } } });
    });
    await page.goto("/");
    const task = page.locator("#task");
    await task.fill("What is the current price?");
    await page.locator("#request form").first().getByRole("button", { name: /availability|preview|check|quote/i }).click();
    await expect(page.getByText(/which asset/i)).toBeVisible();
    await page.getByRole("button", { name: "BTC/USD", exact: true }).click();
    await expect(page.getByText("BTC/USD snapshot with source and retrieval time", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /approve payment|pay [\d.]/i })).toHaveCount(0);
    expect(checks).toBe(1);

    await page.getByText("Open order receipt", { exact: true }).click();
    await page.locator("#order-receipt").setInputFiles({ name: "receipt.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ version: 1, origin: baseURL, network: "hedera:testnet", orderId: id, accessToken: token })) });
    await expect(page.getByText("Saved browser test result.", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("free request entry is usable while checkout readiness is pending", async ({ page }) => {
  let unblock!: () => void;
  const pending = new Promise<void>(resolve => { unblock = resolve; });
  await page.route("**/api/readiness", async route => {
    await pending;
    await route.fulfill({ json: { checkoutAvailable: { testnet: false }, testnetCheckoutBlocker: "configuration" } });
  });
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.locator("#task").fill("Can you look up 0xpay.fun?");
    await page.getByRole("button", { name: /Check availability/ }).click();
    await expect(page.getByRole("button", { name: /Find API listings for 0xpay.fun/i })).toBeVisible();
  } finally { unblock(); }
});

test("pair selection only fills the form; task-specific checkout can recover without losing the brief", async ({ page }) => {
  let refreshed = false;
  let requests = 0;
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: true }, rhizoCheckoutAvailable: { testnet: refreshed },
  } }));
  page.on("request", req => { if (new URL(req.url()).pathname === "/api/quote") requests++; });
  await page.goto("/?capability=market-snapshot");
  const form = page.locator("#request form").first();
  await page.getByRole("group", { name: "Prefill a market snapshot request" }).getByRole("button", { name: "BTC/USD" }).click();
  await expect(page.getByRole("button", { name: "BTC/USD", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(form.getByRole("button", { name: "Preview price" })).toBeVisible();
  await page.getByRole("button", { name: "Set a budget and deadline" }).click();
  await page.locator("#maxPrice").fill("0.2");
  await expect(form.getByRole("button", { name: "Check quote" })).toBeVisible();
  const brief = "Get a BTC market brief";
  await page.locator("#task").fill(brief);
  await expect(form.getByText("The text supplier is unavailable for checkout.", { exact: false })).toBeVisible();
  refreshed = true;
  await form.getByRole("button", { name: "Refresh status" }).click();
  await expect(form.getByRole("button", { name: "Check quote" })).toBeVisible();
  await expect(page.locator("#task")).toHaveValue(brief);
  await expect(page.locator("#maxPrice")).toHaveValue("0.2");
  expect(requests).toBe(0);
});

test("refreshing a recovered worker updates an existing price preview", async ({ page }) => {
  let workerReady = false;
  let quoteChecks = 0;
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: workerReady }, testnetCheckoutBlocker: workerReady ? null : "worker",
  } }));
  await page.route("**/api/quote", route => {
    quoteChecks++;
    return route.fulfill({ json: { kind: "matched", estimatedTotal: "0.015",
      message: "Quote preview only. Checkout is paused while the fulfillment worker is unavailable." } });
  });
  await page.goto("/?capability=market-snapshot&pair=HBAR-USD");
  await expect(page.getByText(/The order worker is temporarily unavailable/)).toBeVisible();
  await page.getByRole("button", { name: "Preview price" }).click();
  await expect(page.getByRole("region", { name: "Request result" })).toContainText("Checkout is paused");
  workerReady = true;
  await page.getByRole("button", { name: "Refresh status" }).click();
  await expect(page.getByRole("region", { name: "Request result" })).toContainText("Checkout is available.");
  await expect(page.getByText(/Checkout is paused while/)).toHaveCount(0);
  expect(quoteChecks).toBe(1);
});

test("a smaller request clears the previous spending limit and starts an unsigned estimate", async ({ page }) => {
  const payloads: Record<string, unknown>[] = [];
  await page.route("**/api/readiness", route => route.fulfill({ status: 503 }));
  await page.route("**/api/quote", route => {
    payloads.push(route.request().postDataJSON());
    return route.fulfill({ json: payloads.length === 1
      ? { kind: "unavailable", message: "The explanation supplier could not quote this brief.",
        alternatives: [{ label: "Check BTC/USD price only", task: "Get a current BTC/USD market snapshot" }] }
      : { kind: "matched", message: "Price estimate only.", estimatedTotal: "0.015" } });
  });
  await page.goto("/");
  await page.locator("#task").fill("Get a BTC/USD market brief");
  await expect(page.getByText(/Could not check checkout status/)).toBeVisible();
  await expect(page.locator("#maxPrice")).toBeHidden();
  await page.getByRole("button", { name: "Set a budget and deadline" }).click();
  await page.locator("#maxPrice").fill("0.10");
  await page.getByRole("button", { name: "Preview price" }).click();
  await page.getByRole("button", { name: "Check BTC/USD price only" }).click();
  await expect(page.getByText("Price estimate only.", { exact: true })).toBeVisible();
  await expect(page.locator("#maxPrice")).toBeHidden();
  await expect(page.locator("#maxPrice")).toHaveValue("");
  expect(payloads).toMatchObject([
    { task: "Get a BTC/USD market brief", maxPrice: "0.10" },
    { task: "Get a current BTC/USD market snapshot" },
  ]);
  expect(payloads[1]).not.toHaveProperty("maxPrice");
  await expect(page.getByRole("button", { name: /pay|connect wallet to pay/i })).toHaveCount(0);
});

test("the capabilities page and its free tools are visible before checkout readiness completes", async ({ page }) => {
  let unblock!: () => void;
  const pending = new Promise<void>(resolve => { unblock = resolve; });
  await page.route("**/api/readiness", async route => {
    await pending;
    await route.fulfill({ json: { checkoutAvailable: { testnet: false } } });
  });
  try {
    await page.goto("/capabilities", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("link", { name: "Hedera x402 supplier search", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Hedera network exchange rate", exact: true })).toBeVisible();
  } finally { unblock(); }
});

test("keeps the selected network, previews both spending branches, and refreshes stale checkout", async ({ page }) => {
  await page.clock.install();
  let ready = true;
  const networks: string[] = [];
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: ready }, conditionalCheckoutAvailable: { testnet: ready },
  } }));
  await page.route("**/api/quote", route => {
    const { network, confirmTestnet } = route.request().postDataJSON();
    networks.push(confirmTestnet ? "hedera:testnet" : network);
    return route.fulfill({ json: network === "hedera:mainnet" && !confirmTestnet
      ? { kind: "unavailable", message: "This request is available on Hedera Testnet only.", requiresTestnetConfirmation: true }
      : { kind: "matched", network: "hedera:testnet", message: "Price estimate only.", estimatedTotal: "0.015", conditionalPolicy: { direction: "below", thresholdUsd: "50000" } }
    });
  });
  await page.goto("/?network=hedera:mainnet");
  const form = page.locator("#request form");
  const network = form.getByLabel("Hedera network");
  await expect(network).toHaveValue("hedera:mainnet");
  await expect(page.getByRole("heading", { name: "Hire an agent to get work done." })).toBeVisible();
  await form.locator("#task").fill("Check if BTC/USD is below $50,000 and buy confirmation only if Kraken meets the condition.");
  await form.getByRole("button", { name: "Check availability" }).click();
  await expect(page.getByText("This request is available on Hedera Testnet only.")).toBeVisible();
  await page.getByRole("button", { name: "Check Testnet price" }).click();
  const spending = page.getByRole("region", { name: "When TaskRoute pays a supplier" });
  await expect(spending.getByText("Kraken meets the rule", { exact: true })).toBeVisible();
  await expect(spending.getByText(/Supplier spend is 0 test HBAR/)).toBeVisible();
  expect(networks).toEqual(["hedera:mainnet", "hedera:testnet"]);
  ready = false;
  await page.clock.runFor(30_500);
  await expect(form.getByText(/Hedera testnet checkout is unavailable/)).toBeVisible();
});

test("a gateway timeout offers a quote retry with the same request", async ({ page }) => {
  let calls = 0;
  const task = "Get the BTC/USD price";
  await page.route("**/api/quote", route => {
    expect(route.request().postDataJSON().task).toBe(task);
    return ++calls === 1 ? route.fulfill({ status: 504, contentType: "text/plain", body: "Gateway timeout" })
      : route.fulfill({ json: { kind: "matched", estimatedTotal: "0.015", message: "Price checked." } });
  });
  await page.goto("/");
  await page.locator("#task").fill(task);
  await page.locator("#request form button[type=submit]").click();
  await expect(page.getByText(/The quote check timed out/)).toBeVisible();
  await page.getByRole("button", { name: "Retry quote check" }).click();
  await expect(page.getByText("Price checked.", { exact: true })).toBeVisible();
  expect(calls).toBe(2);
});

test("an imported private receipt retains the approved rule before the agent evaluates it", async ({ page, baseURL }) => {
  const id = "00000000-0000-4000-8000-000000000440";
  await page.route("**/api/orders/" + id, route => route.fulfill({ json: { id, status: "settling" } }));
  await page.goto("/");
  await page.getByText("Open order receipt", { exact: true }).click();
  await page.locator("#order-receipt").setInputFiles({ name: "receipt.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: 1, origin: baseURL, network: "hedera:testnet", orderId: id,
      accessToken: "a".repeat(43), conditionalPolicy: { direction: "below", thresholdUsd: "50000" } })) });
  await expect(page.getByText("Approved rule: BTC/USD below $50000", { exact: true })).toBeVisible();
});


test("a conditional quote cannot open payment for the wrong buyer rule", async ({ page }) => {
  const id = "00000000-0000-4000-8000-000000000441";
  await page.route("**/api/quote", route => route.fulfill({ json: {
    kind: "matched", message: "Fixed quote.", conditionalPolicy: { direction: "above", thresholdUsd: "50000" },
    quote: { id, amount: "0.02", currency: "HBAR", network: "hedera:testnet", checkoutPath: "/api/checkout/" + id,
      expiresAt: new Date(Date.now() + 120_000).toISOString(), deliveryDeadline: new Date(Date.now() + 900_000).toISOString() },
  } }));
  await page.goto("/");
  await page.locator("#task").fill("Check if BTC/USD is below $50,000 and buy confirmation only if Kraken meets the condition.");
  await page.getByRole("button", { name: "Set a budget and deadline" }).click();
  await page.locator("#maxPrice").fill("0.1");
  await page.locator("#request form button[type=submit]").click();
  await expect(page.getByText(/The quote returned a different rule/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect wallet to pay" })).toHaveCount(0);
});

test("assisted planning asks permission and waits for approval before requesting a quote", async ({ page }) => {
  const task = "If a Kraken BTC trade is valued under $95k, I'd like a second reading.";
  const canonical = "Check if BTC/USD is below $95000 and buy confirmation only if Kraken meets the condition.";
  let quotes = 0;
  await page.route("**/api/plan", route => {
    expect(route.request().postDataJSON()).toEqual({ task, network: "hedera:testnet", allowExternal: true });
    return route.fulfill({ json: { kind: "proposed", source: "groq", plan: {
      version: 1, network: "hedera:testnet", task: canonical, objective: "BTC/USD threshold verification", paid: true,
      capabilityId: "conditional-market-verification", steps: [
        { id: "primary", label: "Check Kraken", dependsOn: [], charge: "free" },
        { id: "confirm", label: "Buy Oracle7 only if the rule passes", dependsOn: ["primary"], charge: "conditional" },
      ],
    } } });
  });
  await page.route("**/api/quote", route => {
    quotes++;
    expect(route.request().postDataJSON()).toMatchObject({ task: canonical, network: "hedera:testnet" });
    return route.fulfill({ json: { kind: "matched", message: "Price estimate only.", estimatedTotal: "0.02",
      conditionalPolicy: { direction: "below", thresholdUsd: "95000" } } });
  });
  await page.goto("/");
  await page.locator("#task").fill(task);
  await page.getByText("Plan an unfamiliar request", { exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Allow assisted planning" })).not.toBeChecked();
  await page.getByRole("checkbox", { name: "Allow assisted planning" }).check();
  await page.getByRole("button", { name: "Plan this request", exact: true }).click();
  const work = page.getByRole("region", { name: "Proposed work plan" });
  await expect(work).toContainText("Buy Oracle7 only if the rule passes");
  expect(quotes).toBe(0);
  await work.getByRole("button", { name: "Approve plan and check quote" }).click();
  await expect(page.getByRole("region", { name: "When TaskRoute pays a supplier" })).toContainText("95000");
  expect(quotes).toBe(1);
});

test("an unsupported video brief only checks TaskRoute availability", async ({ page }) => {
  const brief = "Make a five-second vertical UGC video for a steel water bottle.";
  const requests: string[] = [];
  page.on("request", request => { requests.push(request.url()); });
  await page.route("**/api/quote", async route => {
    expect(route.request().postDataJSON()).toEqual({ task: brief, network: "hedera:testnet" });
    await route.continue();
  });
  await page.goto("/");
  await page.locator("#task").fill(brief);
  await page.getByRole("button", { name: "Check availability" }).click();
  const result = page.getByRole("region", { name: "Request result" });
  await expect(result).toContainText("Video generation checkout is unavailable");
  await expect(result.getByRole("button", { name: "Find video suppliers" })).toBeVisible();
  await expect(result.getByRole("button", { name: /pay/i })).toHaveCount(0);
  expect(requests.some(url => /api\.x402video|\/api\/checkout/.test(url))).toBe(false);
});

test("a buyer sees available, empty and unavailable supplier matches without starting checkout", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 820 });
  const task = "Make a five-second UGC video for an insulated water bottle.";
  const external = "https://media.example.com/v1/video";
  const blocked = "https://example.com@127.0.0.1/internal";
  const outbound: string[] = [];
  page.on("request", request => {
    if (/\/api\/(?:checkout|plan)|media\.example\.com/.test(request.url())) outbound.push(request.url());
  });
  await page.route("**/api/readiness", route => route.fulfill({ json: { checkoutAvailable: { testnet: true } } }));
  let calls = 0;
  await page.route("**/api/quote", route => {
    expect(route.request().postDataJSON()).toEqual({ task, network: "hedera:testnet" });
    calls++;
    const listings = calls === 1 ? [
      { name: "Video input", endpoint: external, description: "Short video generation", price: "0.1 test HBAR", source: "Example catalog" },
      { name: "Unexpected entry", endpoint: blocked, description: "", price: "", source: "Example catalog" },
    ] : [];
    return route.fulfill({ json: {
      kind: "unavailable", message: "Video generation checkout is unavailable.",
      supplierDiscovery: { network: "hedera:testnet", state: calls === 3 ? "unavailable" : "available", partial: calls === 1,
        steps: [{ query: "video generation", offers: listings.length, listings }, { query: "captioning", offers: 0, listings: [] }] },
    } });
  });
  await page.goto("/");
  await page.locator("#task").fill(task);
  const submit = page.getByRole("button", { name: "Check availability" });
  await submit.click();
  const result = page.getByRole("region", { name: "Request result" });
  const shortlist = result.getByRole("region", { name: "Supplier shortlist" });
  await expect(shortlist.getByText("Hedera testnet")).toBeVisible();
  await expect(shortlist.getByText("Catalog listings only.", { exact: false })).toBeVisible();
  await expect(shortlist.getByText("Coverage is partial.", { exact: false })).toBeVisible();
  await expect(shortlist.getByRole("heading", { name: "video generation" })).toBeVisible();
  await expect(shortlist.getByRole("heading", { name: "captioning" })).toBeVisible();
  await expect(shortlist.getByRole("link", { name: "Open Video input endpoint in a new tab" })).toHaveAttribute("href", external);
  await expect(shortlist.getByRole("link", { name: /Unexpected entry/ })).toHaveCount(0);
  await expect(shortlist.getByText("Catalog price 0.1 test HBAR", { exact: false })).toBeVisible();
  await expect(shortlist.getByText("No matching offers in the catalogs checked.")).toHaveCount(1);
  await expect(result.getByRole("button", { name: /pay/i })).toHaveCount(0);
  expect(await shortlist.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(calls).toBe(1);

  await submit.click();
  await expect(shortlist.getByText("No matching offers in the catalogs checked.")).toHaveCount(2);
  await submit.click();
  await expect(shortlist.getByText("Supplier search is temporarily unavailable.")).toBeVisible();
  await expect(result.getByRole("button", { name: /pay/i })).toHaveCount(0);
  expect(calls).toBe(3);
  expect(outbound).toEqual([]);
});

test("a conditional walkthrough stays usable during a supplier outage without connecting a wallet", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 850 });
  let checks = 0;
  let releaseQuote!: () => void;
  const quoteGate = new Promise<void>(resolve => { releaseQuote = resolve; });
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: true }, conditionalCheckoutAvailable: { testnet: false },
  } }));
  await page.route("**/api/quote", async route => {
    checks++;
    await quoteGate;
    await route.fulfill({ status: 503, json: {
      kind: "unavailable", message: "Oracle7 could not quote the confirmation required by your rule. You have not been charged.",
      conditionalPolicy: { direction: "below", thresholdUsd: "50000" },
    } });
  });
  await page.goto("/");
  await page.getByRole("link", { name: "See a sample purchase decision" }).click();
  const sample = page.getByRole("region", { name: "Sample procurement decision" });
  await expect(sample).toContainText("$51,000 sample reading");
  await expect(sample.getByRole("status")).toContainText("Skip second source");
  const marker = sample.locator(".conditional-example-track > span");
  const startPosition = (await marker.boundingBox())!.x;
  const below = sample.getByRole("button", { name: "$49,000", exact: true });
  await below.focus();
  await below.press("Space");
  await expect(below).toHaveAttribute("aria-pressed", "true");
  await expect(sample.getByRole("status")).toContainText("$49,000 sample reading");
  await expect(sample.getByRole("status")).toContainText("Would request confirmation");
  await expect.poll(async () => (await marker.boundingBox())!.x).toBeLessThan(startPosition - 20);
  expect(checks).toBe(0);
  await expect(sample).toContainText("Example prices only.");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(sample.locator(".conditional-example-track > span")).toHaveCSS("transition-duration", "0s");
  await page.getByRole("link", { name: "Try live price preview" }).click();
  const status = page.locator(".quote-status");
  const idleHeight = (await status.boundingBox())!.height;
  try {
    await page.getByRole("button", { name: "Preview price" }).click();
    await expect(status).toHaveText("Checking request…");
    expect((await status.boundingBox())!.height).toBe(idleHeight);
  } finally { releaseQuote(); }
  const result = page.getByRole("region", { name: "Request result" });
  await expect(result).toContainText("Oracle7 could not quote");
  await expect(status).toHaveText("Request unavailable");
  expect((await status.boundingBox())!.height).toBe(idleHeight);
  await expect(result).toContainText("You have not been charged");
  await expect(result.getByRole("link", { name: "View sample decision" })).toHaveAttribute("href", "#sample-decision");
  await expect(result.getByRole("button", { name: /pay/i })).toHaveCount(0);
  await expect(sample).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});


for (const width of [320, 1366]) {
  test("the homepage routes a Mainnet fee lookup and asks before moving a snapshot to Testnet at " + width + "px", async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    const sent: Record<string, unknown>[] = [];
    const mainnetRate = "Show the Hedera network fee conversion on Mainnet.";
    const mainnetSnapshot = width === 320 ? "Get a current BTC/USD market snapshot on Mainnet." : "Get a current BTC/USD market snapshot";
    await page.route("**/api/readiness", route => route.fulfill({ json: { checkoutAvailable: { testnet: false } } }));
    await page.route("**/api/quote", async route => {
      const input = route.request().postDataJSON();
      sent.push(input);
      if (input.task === mainnetRate) {
        return route.fulfill({ json: { kind: "exchange-rate", network: "hedera:mainnet", usdPerHbar: "0.10",
          expiresAt: "2026-12-06T10:00:00.000Z", source: "https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate",
          message: "Hedera uses this rate to convert network fees." } });
      }
      const work = { deliverable: "BTC/USD snapshot with source and retrieval time", steps: ["Check the pair"] };
      if (!input.confirmTestnet) {
        return route.fulfill({ json: { kind: "unavailable", message: "BTC/USD snapshots are available on Hedera Testnet only.",
          work, requiresTestnetConfirmation: true } });
      }
      return route.fulfill({ json: { kind: "matched", network: "hedera:testnet", message: "Price estimate only.",
        estimatedTotal: "0.015", work } });
    });
    await page.goto("/");
    const form = page.locator("#request form").first();
    const task = form.locator("#task");
    const picker = form.locator("#request-network");
    const result = page.getByRole("region", { name: "Request result" });
    await task.fill(mainnetRate);
    await expect(picker).toHaveValue("hedera:mainnet");
    await expect(form.locator("#maxPrice")).toBeHidden();
    await form.getByRole("button", { name: "Look up network rate" }).click();
    await expect(result).toContainText("convert network fees");
    await expect(result.getByRole("link", { name: "Hedera Mirror Node" })).toHaveAttribute("href", /mainnet-public/);
    expect(sent[0]).toEqual({ task: mainnetRate, network: "hedera:mainnet" });

    await expect(page.getByRole("link", { name: "Look up network rate", exact: true })).toHaveAttribute("href", /network=hedera%3Amainnet/);
    await expect(page.getByRole("link", { name: "Search supplier listings", exact: true })).toHaveAttribute("href", /network=hedera%3Amainnet/);
    if (width !== 320) {
      await task.fill("");
      await picker.selectOption("hedera:mainnet");
    }
    await task.fill(mainnetSnapshot);
    await form.getByRole("button", { name: "Set a budget and deadline" }).click();
    await form.locator("#deadline").selectOption("today");
    await form.locator("#maxPrice").fill("0.08");
    await form.getByRole("button", { name: "Check availability" }).click();
    await expect(result).toContainText("BTC/USD snapshots are available on Hedera Testnet only.");
    await expect(result.getByRole("link", { name: "Browse supported capabilities" })).toHaveCount(0);
    await expect(form.locator("button[type=submit]")).toHaveCount(0);
    await result.getByRole("button", { name: "Check Testnet price" }).click();
    await expect(result).toContainText("Request understood");
    await expect(result).toContainText("Price estimate only.");
    await expect(task).toHaveValue(mainnetSnapshot);
    await expect(form.locator("#deadline")).toHaveValue("today");
    await expect(form.locator("#maxPrice")).toHaveValue("0.08");
    await expect(result.getByRole("button", { name: /pay/i })).toHaveCount(0);
    expect(sent.slice(1)).toEqual([
      { task: mainnetSnapshot, deadline: "today", maxPrice: "0.08", network: "hedera:mainnet" },
      { task: mainnetSnapshot, deadline: "today", maxPrice: "0.08", network: "hedera:mainnet", confirmTestnet: true },
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("a recognized Testnet request retains the understood result during a supplier outage", async ({ page }) => {
  await page.route("**/api/readiness", route => route.fulfill({ json: { checkoutAvailable: { testnet: true } } }));
  await page.route("**/api/quote", route => {
    expect(route.request().postDataJSON()).toEqual({ task: "Get a current BTC/USD market snapshot", network: "hedera:testnet" });
    return route.fulfill({ status: 503, json: {
      kind: "unavailable", message: "No eligible supplier can quote this request right now. You have not been charged.",
      work: { deliverable: "BTC/USD snapshot with source and retrieval time", steps: ["Check the pair"] },
    } });
  });
  await page.goto("/");
  await page.locator("#task").fill("Get a current BTC/USD market snapshot");
  await page.getByRole("button", { name: "Preview price" }).click();
  const result = page.getByRole("region", { name: "Request result" });
  await expect(result).toContainText("Request understood");
  await expect(result).toContainText("BTC/USD snapshot with source and retrieval time");
  await expect(result).toContainText("No eligible supplier");
  await expect(result.getByRole("button", { name: "Retry quote check" })).toBeVisible();
  await expect(result.getByRole("button", { name: /pay/i })).toHaveCount(0);
});

test("free tool shortcuts retain the selected Mainnet network", async ({ page }) => {
  await page.goto("/");
  await page.locator("#request-network").selectOption("hedera:mainnet");
  await page.getByRole("link", { name: "Look up network rate", exact: true }).click();
  await expect(page).toHaveURL(/capability=network-exchange-rate&network=hedera%3Amainnet/);
  await expect(page.locator("#request-network")).toHaveValue("hedera:mainnet");
  await page.getByRole("link", { name: "Search supplier listings", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Network", exact: true })).toHaveValue("hedera:mainnet");
  await expect(page.getByText("Exact catalog lookup for this link", { exact: true })).toHaveCount(0);
});

test("a plain-language text request previews the text supplier without renaming the task", async ({ page }) => {
  const task = "Explain how a Merkle tree works in simple terms.";
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: true }, rhizoCheckoutAvailable: { testnet: false },
  } }));
  await page.route("**/api/quote", route => {
    expect(route.request().postDataJSON()).toEqual({ task, network: "hedera:testnet" });
    return route.fulfill({ json: {
      kind: "matched", capabilityId: "rhizo-chat", network: "hedera:testnet", estimatedTotal: "0.096",
      work: { deliverable: "A short AI explanation without web research", steps: ["Buy one text response from Rhizo"] },
      inputSharing: "After payment, TaskRoute sends your prompt to Rhizo.",
      message: "Price estimate only. Text checkout is paused.",
    } });
  });
  await page.goto("/");
  await page.locator("#task").fill(task);
  await page.getByRole("button", { name: "Preview price" }).click();
  const result = page.getByRole("region", { name: "Request result" });
  await expect(result).toContainText("A short AI explanation without web research");
  await expect(result).toContainText("0.096 test HBAR");
  await expect(result).toContainText("Price estimate only");
  await expect(result.getByRole("button", { name: /^Pay|^Connect wallet to pay/i })).toHaveCount(0);
  await expect(page.locator("#task")).toHaveValue(task);
});

test("one buyer brief returns a same-network rate and catalog CSV together on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 820 });
  const network = "hedera:mainnet";
  const rateTask = "Show the Hedera fee conversion on Mainnet";
  const csvTask = "export the x402 directory as CSV";
  const task = rateTask + " and " + csvTask;
  await page.route("**/api/quote", route => {
    expect(route.request().postDataJSON()).toEqual({ task, network });
    return route.fulfill({ json: {
      kind: "combined", complete: true, network, message: "All requested lookups completed.",
      results: [
        { task: rateTask, result: { kind: "exchange-rate", network, usdPerHbar: "0.04",
          expiresAt: "2030-01-01T00:00:00Z", source: "https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate",
          message: "Current network fee conversion." } },
        { task: csvTask, result: { kind: "catalog", network, csv: "endpoint,network\r\nexample,hedera:mainnet\r\n",
          message: "1 matching offer on Hedera mainnet." } },
      ],
    } });
  });
  await page.goto("/");
  await page.locator("#task").fill(task);
  await page.getByRole("button", { name: "Run lookups", exact: true }).click();
  const result = page.getByRole("region", { name: "Request result" });
  await expect(result.getByText("0.04 USD per HBAR")).toBeVisible();
  await expect(result.getByText("1 matching offer on Hedera mainnet.")).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent("download"), result.getByRole("button", { name: "Download results CSV" }).click()]);
  expect(file.suggestedFilename()).toBe("hedera-mainnet-x402-catalog.csv");
  await expect(result.getByRole("button", { name: /^Pay|^Connect wallet to pay/i })).toHaveCount(0);
  await expect(page.locator("#task")).toHaveValue(task);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("one combined paid brief previews two required outcomes with checkout paused", async ({ page }) => {
  const task = "Write a short welcome note; translate this into Spanish: Good morning.";
  await page.setViewportSize({ width: 320, height: 820 });
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: true }, rhizoCheckoutAvailable: { testnet: true },
    composedCheckoutAvailable: { testnet: false },
  } }));
  await page.route("**/api/quote", route => {
    expect(route.request().postDataJSON()).toEqual({ task, network: "hedera:testnet" });
    return route.fulfill({ json: {
      kind: "matched", capabilityId: "composed-work", network: "hedera:testnet",
      work: { deliverable: "Both requested results in one delivery", steps: ["A short plain-text draft", "A short translation into Spanish"] },
      estimatedTotal: "0.192", message: "Quote preview only. Combined checkout needs compatible web and worker releases.",
    } });
  });
  await page.goto("/");
  await page.locator("#task").fill(task);
  await page.getByRole("button", { name: "Preview price" }).click();
  const result = page.getByRole("region", { name: "Request result" });
  await expect(result).toContainText("Both requested results in one delivery");
  await expect(result).toContainText("0.192 test HBAR");
  await expect(result).toContainText("Quote preview only");
  await result.getByText("Work requested").click();
  await expect(result.getByText("A short translation into Spanish")).toBeVisible();
  await expect(result.getByRole("button", { name: /^Pay|^Connect wallet to pay/i })).toHaveCount(0);
  await expect(page.locator("#task")).toHaveValue(task);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("a dependent translation appears as part of one held checkout preview", async ({ page }) => {
  const task = "Write a short welcome note, then translate it into Spanish.";
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: true }, composedCheckoutAvailable: { testnet: false },
  } }));
  await page.route("**/api/quote", route => {
    expect(route.request().postDataJSON()).toEqual({ task, network: "hedera:testnet" });
    return route.fulfill({ json: {
      kind: "matched", capabilityId: "composed-work", network: "hedera:testnet", estimatedTotal: "0.192",
      work: { deliverable: "Both requested results in one delivery",
        steps: ["A short plain-text draft", "A translation of the first result into Spanish"] },
      inputSharing: "After payment, TaskRoute sends the first step to the text supplier. Its verified result becomes the source for the second step.",
      message: "Quote preview only. Combined checkout needs compatible web and worker releases.",
    } });
  });
  await page.goto("/");
  await page.locator("#task").fill(task);
  await page.getByRole("button", { name: "Preview price" }).click();
  const result = page.getByRole("region", { name: "Request result" });
  await expect(result.getByText(/Its verified result becomes the source/)).toBeVisible();
  await result.getByText("Work requested").click();
  await expect(result.getByText("A translation of the first result into Spanish")).toBeVisible();
  await expect(result.getByRole("button", { name: /^Pay|^Connect wallet to pay/i })).toHaveCount(0);
  await expect(page.locator("#task")).toHaveValue(task);
});

test("a free lookup and paid text step share a single checkout preview", async ({ page }) => {
  const task = "Show the Hedera network fee conversion, then write a short welcome note.";
  await page.setViewportSize({ width: 320, height: 820 });
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: true }, mixedCheckoutAvailable: { testnet: false },
  } }));
  await page.route("**/api/quote", route => {
    expect(route.request().postDataJSON()).toEqual({ task, network: "hedera:testnet" });
    return route.fulfill({ json: {
      kind: "matched", capabilityId: "mixed-work", network: "hedera:testnet", estimatedTotal: "0.096",
      work: { deliverable: "One paid result and the requested lookup results",
        steps: ["Show the Hedera network fee conversion", "write a short welcome note."] },
      supplierPricingNote: "Only the paid step carries a supplier cap. TaskRoute runs the lookups before buying that input.",
      message: "Quote preview only. Mixed checkout needs compatible web and worker releases.",
    } });
  });
  await page.goto("/");
  await page.locator("#task").fill(task);
  await page.getByRole("button", { name: "Preview price" }).click();
  const result = page.getByRole("region", { name: "Request result" });
  await expect(result).toContainText("One paid result and the requested lookup results");
  await expect(result).toContainText("Only the paid step carries a supplier cap");
  await expect(result).toContainText("Quote preview only");
  await expect(result.getByRole("button", { name: /^Pay|^Connect wallet to pay/i })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("a mixed Scoutbook request uses Scoutbook checkout readiness independently of mixed text checkout", async ({ page }) => {
  const task = "Find open crypto contests and bounties, and show the Hedera network fee conversion.";
  await page.setViewportSize({ width: 320, height: 820 });
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: true }, mixedCheckoutAvailable: { testnet: false },
    scoutbookCheckoutAvailable: { testnet: true }, testnetCheckoutBlocker: null,
  } }));
  await page.route("**/api/quote", route => {
    expect(route.request().postDataJSON()).toMatchObject({ task, network: "hedera:testnet", maxPrice: "0.1" });
    return route.fulfill({ json: {
      kind: "matched", capabilityId: "mixed-work", network: "hedera:testnet", estimatedTotal: "0.06",
      work: { deliverable: "One paid result and the requested lookup results", steps: [task] },
      message: "Fixture shows a preview without a payable quote.",
    } });
  });
  await page.goto("/");
  await page.locator("#task").fill(task);
  await page.getByRole("button", { name: "Set a budget and deadline" }).click();
  await page.getByRole("spinbutton", { name: "Order limit, excluding wallet fees" }).fill("0.1");
  await page.getByRole("button", { name: "Check quote" }).click();
  const result = page.getByRole("region", { name: "Request result" });
  await expect(result).toContainText("One paid result and the requested lookup results");
  await expect(result.getByRole("button", { name: /^Pay|^Connect wallet to pay/i })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
