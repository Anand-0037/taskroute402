import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";

const exportFile = Buffer.from('{"report":"browser test"}\n');
const exportSha256 = createHash("sha256").update(exportFile).digest("hex");

test("shows HCS evidence and compares exact ledger bytes locally while checkout is down", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/ledger/hcs", route => route.fulfill({ json: {
    kind: "indexed", topicId: "0.0.5678", coverageLimited: false, publications: [{
      summary: {
        sequenceNumber: 2, consensusTimestamp: "1796553000.000000009",
        message: {
          type: "taskroute.ledger", seller: "0.0.1234", exportSha256,
          period: { from: "2026-12-05T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
          orders: 1, reconciledOrders: 1, buyerPaymentsTinybars: "2000000", supplierDebitsTinybars: "1000000",
          refundsTinybars: "0", contributionBeforeOperatingCostsTinybars: "-50",
        },
      },
      orders: [{ sequenceNumber: 1, message: {
        orderId: "00000000-0000-0000-0000-000000000001", status: "delivered",
        counterparty: "independent-attested", buyerTransaction: "0.0.1234-1796551000-000000001",
        supplierTransactions: ["0.0.5678-1796551000-000000002"], refundTransactions: [],
      } }],
    }],
  } }));
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/")) requests.push(new URL(request.url()).pathname);
  });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/ledger");
  await expect(page.getByRole("heading", { name: "TaskRoute financial audit" })).toBeVisible();
  await expect(page.getByText("Independent buyer (operator-attested)")).toBeVisible();
  await expect(page.getByRole("link", { name: "Buyer payment" })).toHaveAttribute("href",
    "https://hashscan.io/testnet/transaction/0.0.1234-1796551000-000000001");
  await expect(page.getByRole("link", { name: "Download public ledger JSON" })).toHaveAttribute("href",
    "/api/ledger/hcs?export=" + exportSha256);
  const input = page.getByLabel("Verify a ledger JSON file");
  await input.setInputFiles({ name: "ledger.json", mimeType: "application/json", buffer: exportFile });
  await expect(page.getByRole("status")).toHaveText(/Exact match/);
  await input.setInputFiles({ name: "modified.json", mimeType: "application/json", buffer: Buffer.concat([exportFile, Buffer.from(" ")]) });
  await expect(page.getByRole("status")).toHaveText(/Hash mismatch/);
  expect(requests).toEqual(["/api/ledger/hcs"]);
});

test("does not display confirmation before a topic is configured", async ({ page }) => {
  await page.route("**/api/ledger/hcs", route => route.fulfill({ json: { kind: "unconfigured" } }));
  await page.goto("/ledger");
  await expect(page.getByText("A Hedera testnet audit topic has not been configured.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Download public ledger JSON" })).toHaveCount(0);
});
