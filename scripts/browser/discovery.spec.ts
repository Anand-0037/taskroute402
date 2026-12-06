import { expect, test } from "@playwright/test";

test("lets buyers switch networks and exposes public leads without treating them as offers", async ({ page }) => {
  await page.route("**/api/discovery", async route => {
    const input = route.request().postDataJSON();
    expect(input).toEqual({ query: "Find a transcription service", network: "hedera:mainnet", includeWeb: true, useAI: false });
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
  const indexed = page.getByRole("region", { name: "Indexed x402 offers" });
  await expect(indexed.getByText(/No indexed offers matched this search on Hedera mainnet/)).toBeVisible();
  await expect(indexed.getByRole("link", { name: "Export full Hedera mainnet catalog CSV" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Unverified GitHub project leads" }).getByRole("link", { name: "Transcription project" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Download results CSV" })).toHaveCount(0);
});

test("switching networks invalidates an in-flight supplier search", async ({ page }) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/discovery", async route => {
    const input = route.request().postDataJSON();
    if (input.network === "hedera:testnet") {
      started.resolve();
      await release.promise;
    }
    try {
      await route.fulfill({ json: { ...input, terms: [], catalog: { available: true, listings: [], offers: 0 },
        web: { state: "not_requested", leads: [] } } });
    } catch { /* An obsolete request can be cancelled by the browser. */ }
  });
  await page.goto("/capabilities/x402-directory");
  await page.getByLabel("What supplier service do you need?").fill("Find transcription");
  const submit = page.getByRole("button", { name: "Find suppliers", exact: true });
  await submit.click();
  await started.promise;
  try {
    await page.getByRole("combobox", { name: "Network", exact: true }).selectOption("hedera:mainnet");
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(page.getByText("Sources checked for Hedera mainnet.")).toBeVisible();
    release.resolve();
    await expect(page.getByText("Sources checked for Hedera testnet.")).toHaveCount(0);
  } finally { release.resolve(); }
});

test("AI interpretation is optional and does not enable web leads", async ({ page }) => {
  await page.route("**/api/discovery", route => {
    const input = route.request().postDataJSON();
    expect(input).toEqual({ query: "turn a recording into words", network: "hedera:mainnet", includeWeb: false, useAI: true });
    return route.fulfill({ json: { ...input, interpretation: "fallback", interpreted: false, terms: ["transcription"],
      catalog: { available: true, partial: false, listings: [], offers: 0 },
      web: { state: "not_requested", leads: [] },
    } });
  });
  await page.goto("/capabilities/x402-directory?network=hedera%3Amainnet");
  await page.getByLabel("What supplier service do you need?").fill("turn a recording into words");
  await page.getByRole("checkbox", { name: "Use AI to interpret my request" }).check();
  await expect(page.getByRole("checkbox", { name: "Include public web leads" })).not.toBeChecked();
  await page.getByRole("button", { name: "Find suppliers", exact: true }).click();
  await expect(page.getByText("AI interpretation was unavailable for this search. These results use catalog terms.")).toBeVisible();
  await expect(page.getByText("Sources checked for Hedera mainnet.")).toBeVisible();
});
