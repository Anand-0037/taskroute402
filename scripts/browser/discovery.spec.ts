import { expect, test } from "@playwright/test";

test("lets buyers switch networks and exposes public leads without treating them as offers", async ({ page }) => {
  await page.route("**/api/discovery", async route => {
    const input = route.request().postDataJSON();
    expect(input).toEqual({ query: "Find a transcription service", network: "hedera:mainnet", includeWeb: true });
    await route.fulfill({ json: {
      ...input, interpreted: false, terms: ["transcription"], paymentRequired: false,
      catalog: { available: true, partial: false, offers: 0, listings: [], exportedOffers: 0 },
      web: { state: "available", provider: "github",
        leads: [{ url: "https://github.com/example/transcription", title: "Transcription project", description: "A public description" }] },
    } });
  });
  await page.goto("/capabilities/x402-directory");
  await page.getByLabel("What supplier service do you need?").fill("Find a transcription service");
  await page.getByRole("combobox", { name: "Network", exact: true }).selectOption("hedera:mainnet");
  await page.getByRole("checkbox", { name: "Include public web leads" }).check();
  await page.getByRole("button", { name: "Find suppliers", exact: true }).click();
  await expect(page.getByText(/No matching offers were found/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Unverified GitHub project leads" }).getByRole("link", { name: "Transcription project" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Download results CSV" })).toHaveCount(0);
});
