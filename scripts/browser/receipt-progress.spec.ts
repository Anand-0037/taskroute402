import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { MixedLookupResult } from "../../lib/mixed-work";

test("receipt shows confirmed purchases separately from delivery on a narrow screen", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const id = "00000000-0000-4000-8000-000000000625";
  const accessToken = "a".repeat(43);
  const first = { position: 1, budget: "50", status: "confirmed", amount: "50", transaction: "0.0.2@10.1" };
  const marketSnapshot = { pair: "BTC/USD", priceUsd: "61000.00", source: "Oracle7",
    observedAt: null, aggregatedAt: null, retrievedAt: "2026-12-05T12:00:30.000Z" };
  let delivered = false;
  await page.route("**/api/orders/" + id, async route => {
    expect(route.request().headers().authorization).toBe("Bearer " + accessToken);
    await route.fulfill({ json: {
      id, capabilityId: "market-brief", status: delivered ? "delivered" : "fulfilling",
      transaction: "0.0.1@9.1", amountPaid: "100",
      subcontractSteps: [first, { position: 2, budget: "30", status: delivered ? "confirmed" : "queued",
        amount: delivered ? "30" : null, transaction: delivered ? "0.0.2@11.1" : null }],
      result: delivered ? { kind: "text", content: "BTC-USD market snapshot\nReported price: $61,000.00\nSupplier: Oracle7" } : undefined,
      marketSnapshot: delivered ? marketSnapshot : undefined,
    } });
  });
  await page.goto("/");
  await page.getByText("Open order receipt", { exact: true }).click();
  await page.locator("#order-receipt").setInputFiles({ name: "receipt.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: 1, network: "hedera:testnet", origin: baseURL, orderId: id, accessToken })) });
  const timeline = page.getByRole("list", { name: "Order progress" });
  await expect(timeline.getByText("Buyer paid")).toBeVisible();
  await expect(timeline.getByText("One of two payments confirmed")).toBeVisible();
  await expect(timeline.getByText("No recorded delivery")).toBeVisible();
  delivered = true;
  await page.getByRole("button", { name: "Refresh order status" }).click();
  await expect(timeline.getByText("Both suppliers paid")).toBeVisible();
  await expect(timeline.getByText("Result delivered")).toBeVisible();
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download market data (JSON)" }).click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe("taskroute-BTC-USD-snapshot.json");
  expect(JSON.parse(await readFile(await file.path(), "utf8"))).toEqual(marketSnapshot);
  expect(await page.locator("#order-receipt-section").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("skipped procurement shows zero supplier spend and a separate unused budget", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 740 });
  const id = "00000000-0000-4000-8000-000000000626";
  await page.route("**/api/orders/" + id, route => route.fulfill({ json: {
    id, status: "delivered", capabilityId: "conditional-market-verification",
    transaction: "0.0.1@9.1", amountPaid: "1500000",
    result: { kind: "text", content: "The quoted threshold condition did not pass." },
    conditionalReceipt: { branch: "skip", spendStatus: "skipped", outcome: "no-trigger",
      policy: { direction: "below", thresholdUsd: "50000" },
      primary: { priceUsd: "51000", source: "Kraken", observedAt: "2026-12-05T12:00:30.000Z" },
      maximumSupplierTinybars: "1000000", actualSupplierTinybars: "0", unusedSupplierTinybars: "1000000",
      sellerFeesTinybars: "0", contributionBeforeOperatingCostsTinybars: "1500000" },
  } }));
  await page.goto("/?capability=conditional-market-verification#request");
  await page.getByText("Open order receipt", { exact: true }).click();
  await page.locator("#order-receipt").setInputFiles({ name: "receipt.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: 1, network: "hedera:testnet", origin: baseURL, orderId: id, accessToken: "a".repeat(43) })) });
  await expect(page.getByText("Purchase skipped")).toBeVisible();
  await expect(page.getByRole("region", { name: "Conditional procurement" }).getByText("Actual supplier spend")).toBeVisible();
  await expect(page.getByText("Unused supplier budget")).toBeVisible();
  await expect(page.getByText("0.015 test HBAR").last()).toBeVisible();
  await expect(page.getByText("Confirmed supplier debit")).toHaveCount(0);
});

test("mixed receipt shows both lookups, the deliverable and separate payments only after delivery", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const id = "00000000-0000-4000-8000-000000000634";
  const accessToken = "a".repeat(43);
  const source = "https://testnet.mirrornode.hedera.com/api/v1/network/exchangerate";
  const expiresAt = "2026-12-05T13:00:00.000Z";
  const csv = "endpoint,method,network,asset,price\r\nhttps://example.test/prices,GET,hedera:testnet,HBAR,2\r\n";
  const fee: MixedLookupResult = { kind: "exchange-rate", network: "hedera:testnet", usdPerHbar: "0.07223300", expiresAt, source };
  const catalog: MixedLookupResult = { kind: "catalog-search", network: "hedera:testnet", query: "price", offers: 1, partial: true, csv };
  let lookupResults: MixedLookupResult[] = [fee];
  await page.route("**/api/orders/" + id, async route => {
    expect(route.request().headers().authorization).toBe("Bearer " + accessToken);
    await route.fulfill({ json: {
      id, capabilityId: "mixed-work", status: "delivered", expectedLookupCount: 2,
      transaction: "0.0.1@9.1", amountPaid: "1500000",
      supplierTransaction: "0.0.2@10.1", supplierDebit: { amountAtomic: "1000000", asset: "0.0.0" },
      result: { kind: "text", content: "This is the paid deliverable.", lookupResults },
    } });
  });
  await page.goto("/");
  await page.getByText("Open order receipt", { exact: true }).click();
  await page.locator("#order-receipt").setInputFiles({ name: "receipt.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: 1, network: "hedera:testnet", origin: baseURL, orderId: id, accessToken })) });
  const receipt = page.getByRole("region", { name: "Order receipt" });
  await expect(receipt.getByText("Delivery evidence is incomplete")).toBeVisible();
  await expect(receipt.getByRole("heading", { name: "Read-only lookup results" })).toHaveCount(0);
  await expect(receipt.getByText("This is the paid deliverable.")).toHaveCount(0);

  lookupResults = [fee, catalog];
  await receipt.getByRole("button", { name: "Refresh order status" }).click();
  const lookups = receipt.getByRole("region", { name: "Read-only lookup results" });
  await expect(lookups.getByText("0.07223300 USD per HBAR")).toBeVisible();
  await expect(lookups.locator("time")).toHaveAttribute("datetime", expiresAt);
  await expect(lookups.getByRole("link", { name: "Hedera Mirror Node" })).toHaveAttribute("href", source);
  await expect(lookups.getByText("Query price")).toBeVisible();
  await expect(lookups.getByText("1 offer. Catalog coverage was partial when checked.")).toBeVisible();
  await expect(receipt.getByText("This is the paid deliverable.")).toBeVisible();
  await expect(receipt.getByRole("link", { name: "Buyer payment on HashScan" })).toBeVisible();
  await expect(receipt.getByRole("link", { name: "Confirmed supplier debit on HashScan" })).toBeVisible();
  const downloaded = page.waitForEvent("download");
  await lookups.getByRole("button", { name: "Download catalog CSV" }).click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe("taskroute-" + id + "-lookup-2.csv");
  expect(await readFile(await file.path(), "utf8")).toBe(csv);
  expect(await receipt.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("a composed receipt links only the validated Scoutbook artifact in either position", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const id = "00000000-0000-4000-8000-000000000635";
  const source = "https://original.devpost.com";
  const injected = "https://generated.devpost.com";
  const scoutbookSourceText = "First opportunity\nSource: " + source;
  let complete = false;
  let independent = false;
  await page.route("**/api/orders/" + id, route => route.fulfill({ json: {
    id, capabilityId: "composed-work", scoutbookComposition: true, status: "delivered",
    scoutbookCompositionIndependent: independent,
    transaction: "0.0.1@9.1", amountPaid: "100",
    subcontractSteps: [
      { position: 1, provider: independent ? "oracle7" : "scoutbook", budget: "50", status: "confirmed", amount: "50", transaction: "0.0.2@10.1" },
      { position: 2, provider: independent ? "scoutbook" : "rhizo", budget: "30", status: complete ? "confirmed" : "pending",
        inputSource: independent ? null : "prior_text",
        amount: complete ? "30" : null, transaction: complete ? "0.0.2@11.1" : null },
    ],
    result: { kind: "text", content: scoutbookSourceText + "\n\nRhizo briefing\nSource: " + injected, scoutbookSourceText },
  } }));
  await page.goto("/");
  await page.getByText("Open order receipt", { exact: true }).click();
  await page.locator("#order-receipt").setInputFiles({ name: "receipt.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: 1, network: "hedera:testnet", origin: baseURL, orderId: id, accessToken: "a".repeat(43) })) });
  const receipt = page.getByRole("region", { name: "Order receipt" });
  await expect(receipt.getByText("Delivery evidence is incomplete")).toBeVisible();
  await expect(receipt.getByText("Rhizo briefing", { exact: false })).toHaveCount(0);
  await expect(receipt.getByRole("region", { name: "Original opportunity listings" })).toHaveCount(0);

  complete = true;
  await receipt.getByRole("button", { name: "Refresh order status" }).click();
  const publishers = receipt.getByRole("region", { name: "Original opportunity listings" });
  await expect(publishers.getByRole("link", { name: "original.devpost.com" })).toHaveAttribute("href", source + "/");
  await expect(receipt.getByRole("link", { name: "generated.devpost.com" })).toHaveCount(0);
  await expect(receipt.getByRole("link", { name: "Step 1 · Scoutbook on HashScan" })).toBeVisible();
  await expect(receipt.getByRole("link", { name: "Step 2 · Rhizo on HashScan" })).toBeVisible();

  independent = true;
  await receipt.getByRole("button", { name: "Refresh order status" }).click();
  await expect(publishers.getByRole("link", { name: "original.devpost.com" })).toHaveAttribute("href", source + "/");
  await expect(receipt.getByRole("link", { name: "generated.devpost.com" })).toHaveCount(0);
  await expect(receipt.getByRole("link", { name: "Step 1 · Oracle7 on HashScan" })).toBeVisible();
  await expect(receipt.getByRole("link", { name: "Step 2 · Scoutbook on HashScan" })).toBeVisible();
  expect(await receipt.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
});
