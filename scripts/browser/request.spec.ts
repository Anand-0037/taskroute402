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
    const { network } = route.request().postDataJSON();
    networks.push(network);
    return route.fulfill({ json: network === "hedera:mainnet"
      ? { kind: "unavailable", message: "Paid orders use testnet." }
      : { kind: "matched", estimatedTotal: "0.015", conditionalPolicy: { direction: "below", thresholdUsd: "50000" } }
    });
  });
  await page.goto("/?network=hedera:mainnet");
  const form = page.locator("#request form");
  const network = form.getByLabel("Hedera network");
  await expect(network).toHaveValue("hedera:mainnet");
  await expect(page.getByRole("heading", { name: "Hire an agent to get work done." })).toBeVisible();
  await form.locator("#task").fill("Check if BTC/USD is below $50,000 and buy confirmation only if Kraken meets the condition.");
  await form.getByRole("button", { name: "Check availability" }).click();
  await expect(page.getByText("Paid orders use testnet.")).toBeVisible();
  await network.selectOption("hedera:testnet");
  await form.getByRole("button", { name: "Preview price" }).click();
  const spending = page.getByRole("region", { name: "When TaskRoute pays a supplier" });
  await expect(spending.getByText("Kraken meets the rule", { exact: true })).toBeVisible();
  await expect(spending.getByText(/Supplier spend is 0 test HBAR/)).toBeVisible();
  expect(networks).toEqual(["hedera:mainnet", "hedera:testnet"]);
  ready = false;
  await page.clock.runFor(30_500);
  await expect(form.getByText(/Hedera testnet checkout is unavailable/)).toBeVisible();
});
