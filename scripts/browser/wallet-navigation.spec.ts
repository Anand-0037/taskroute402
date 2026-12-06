import { expect, test } from "@playwright/test";

test("wallet dialog keeps keyboard focus through a cancelled connection", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "ethereum", { value: {
      isMetaMask: true,
      request: async ({ method }: { method: string }) => {
        if (method !== "eth_requestAccounts") throw Error("Unexpected wallet request");
        await new Promise(resolve => window.addEventListener("decline-connection", resolve, { once: true }));
        throw Error("Connection declined");
      },
    } });
  });

  await page.goto("/");
  const trigger = page.getByRole("button", { name: "Connect wallet", exact: true }).first();
  await trigger.click();
  const dialog = page.getByRole("dialog");
  const choice = dialog.getByRole("button", { name: "MetaMask", exact: true });
  await choice.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("heading")).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("decline-connection")));
  await expect(choice).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("checkout guide explains recovery after closing a tab", async ({ page }) => {
  await page.goto("/docs#browser-checkout");
  await expect(page.getByRole("heading", { name: "MetaMask", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "HashPack or Kabila" })).toBeVisible();
  await page.getByText("Recover a payment", { exact: true }).click();
  await expect(page.getByText(/same TaskRoute web address in the same browser profile on the same device within 24 hours/)).toBeVisible();
});

test("docs lead with a public unsigned quickstart on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 850 });
  await page.goto("/docs");
  const quickstart = page.getByRole("region", { name: "Try TaskRoute without a wallet" });
  await expect(quickstart.getByText(/curl -sS/)).toContainText("https://taskroute402.0xpay.fun/api/quote");
  await expect(quickstart.getByText(/stop before checkout/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Open supplier search" })).toHaveAttribute("href", "/capabilities/x402-directory#catalog-search-title");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
