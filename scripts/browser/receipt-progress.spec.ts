import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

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
