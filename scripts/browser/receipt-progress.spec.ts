import { expect, test } from "@playwright/test";

test("receipt shows confirmed purchases separately from delivery on a narrow screen", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const id = "00000000-0000-4000-8000-000000000625";
  const accessToken = "a".repeat(43);
  const first = { position: 1, budget: "50", status: "confirmed", amount: "50", transaction: "0.0.2@10.1" };
  let delivered = false;
  await page.route("**/api/orders/" + id, async route => {
    expect(route.request().headers().authorization).toBe("Bearer " + accessToken);
    await route.fulfill({ json: {
      id, capabilityId: "market-brief", status: delivered ? "delivered" : "fulfilling",
      transaction: "0.0.1@9.1", amountPaid: "100",
      subcontractSteps: [first, { position: 2, budget: "30", status: delivered ? "confirmed" : "queued",
        amount: delivered ? "30" : null, transaction: delivered ? "0.0.2@11.1" : null }],
      result: delivered ? { kind: "text", content: "Browser fixture brief." } : undefined,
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
  expect(await page.locator("#order-receipt-section").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
