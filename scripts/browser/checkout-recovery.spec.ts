import { expect, test } from "@playwright/test";

const id = "00000000-0000-4000-8000-000000000123";
const to = "0x" + "2".repeat(40);
const hash = "0x" + "c".repeat(64);
const amount = "0.02";
const value = "0x" + (20_000_000_000_000_000n).toString(16);

test.beforeEach(async ({ context }) => {
  await context.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: true },
  } }));
});

function quote(milliseconds: number) {
  const expiresAt = new Date(Date.now() + milliseconds).toISOString();
  return { kind: "matched", message: "Fixture checkout", quote: {
    amount, id, currency: "HBAR", network: "hedera:testnet", expiresAt,
    deliveryDeadline: new Date(Date.now() + 900_000).toISOString(), checkoutPath: "/api/checkout/" + id,
  } };
}

test("expired quote refreshes without opening a wallet or approving a payment", async ({ page }) => {
  let quotes = 0;
  await page.route("**/api/quote", route => route.fulfill({ json: quote(++quotes === 1 ? 500 : 240_000) }));
  await page.goto("/");
  await page.locator("#task").fill("Get the BTC/USD price");
  await page.getByRole("button", { name: "Set a budget and deadline" }).click();
  await page.locator("#maxPrice").fill("0.1");
  await page.locator("#request form button[type=submit]").click();
  await expect(page.getByRole("button", { name: "Refresh quote" })).toBeVisible();
  await page.getByRole("button", { name: "Refresh quote" }).click();
  await expect(page.getByRole("button", { name: "Connect wallet to pay" })).toBeVisible();
  expect(quotes).toBe(2);
});

async function installMetaMaskFixture(context: import("@playwright/test").BrowserContext, broadcast: () => string) {
  await context.exposeBinding("fixtureBroadcast", broadcast);
  await context.addInitScript(() => {
    Object.defineProperty(window, "ethereum", { value: {
      isMetaMask: true,
      request: async ({ method }: { method: string }) => {
        if (method === "eth_requestAccounts" || method === "eth_accounts") return ["0x" + "1".repeat(40)];
        if (method === "eth_chainId") return "0x128";
        if (method === "eth_getBalance") return "0xffffffffffffffff";
        if (method === "eth_gasPrice") return "0x2540be400";
        if (method === "eth_estimateGas") return "0x55f0";
        if (method === "personal_sign") return "0x" + "3".repeat(130);
        if (method === "eth_sendTransaction") {
          const result = await (window as unknown as { fixtureBroadcast(): Promise<string> }).fixtureBroadcast();
          if (result === "declined") throw Object.assign(Error("User declined"), { code: 4001 });
          return result;
        }
        throw Error("Unexpected fixture RPC method");
      },
    } });
  });
}

test("closing a tab after wallet approval resumes the original transfer and opens the receipt", async ({ page, context }) => {
  let approvals = 0;
  let confirms = 0;
  let receiptOnline = false;
  let checkoutOnline = true;
  await context.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: checkoutOnline }, testnetCheckoutBlocker: checkoutOnline ? null : "worker",
  } }));
  await installMetaMaskFixture(context, () => { approvals++; return hash; });
  await context.route("**/api/quote", route => route.fulfill({ json: quote(240_000) }));
  await context.route("**/api/checkout/" + id + "/evm", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { to, value } });
    const body = route.request().postDataJSON();
    if (body.prepare) return route.fulfill({ json: { to, value, expiresAt: quote(240_000).quote.expiresAt } });
    expect(body.hash).toBe(hash);
    if (++confirms === 1) return route.fulfill({ status: 503, json: { message: "Fixture network interruption." } });
    return route.fulfill({ json: { orderId: id, accessToken: "a".repeat(43), status: "paid" } });
  });
  await context.route("**/api/orders/" + id, route => receiptOnline
    ? route.fulfill({ json: { id, status: "delivered", result: { kind: "text", content: "Fixture delivered result" } } })
    : route.fulfill({ status: 503, json: { error: "Fixture offline" } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Connect wallet", exact: true }).first().click();
  await page.getByRole("button", { name: "MetaMask", exact: true }).click();
  await page.locator("#task").fill("Get the BTC/USD price");
  await page.getByRole("button", { name: "Set a budget and deadline" }).click();
  await page.locator("#maxPrice").fill("0.1");
  await page.locator("#request form button[type=submit]").click();
  await expect(page.getByText(/0.02022 test HBAR/)).toBeVisible();
  await page.getByRole("checkbox", { name: /Recover this checkout/ }).check();
  await page.getByRole("button", { name: "Pay 0.02 testnet HBAR" }).click();
  await expect(page.getByRole("button", { name: "Retry the same payment" })).toBeVisible();
  await page.close();
  checkoutOnline = false;
  const recovered = await context.newPage();
  await recovered.goto("/");
  await recovered.getByRole("button", { name: "Resume payment confirmation" }).click();
  await expect(recovered.getByText(/Reconnecting/)).toBeVisible();
  receiptOnline = true;
  await recovered.getByRole("button", { name: "Refresh order status" }).click();
  await expect(recovered.getByText("Fixture delivered result")).toBeVisible();
  await expect(recovered.getByText(/Last checked/)).toBeVisible();
  expect(approvals).toBe(1);
  expect(confirms).toBe(2);
  await recovered.getByRole("button", { name: "Forget saved recovery on this device" }).click();
  await expect(recovered.getByRole("button", { name: "Forget saved recovery on this device" })).toHaveCount(0);
});

test("native rejection unlocks the form only after the server confirms no payment was submitted", async ({ page }) => {
  const checkout = "/api/checkout/" + id;
  const signature = "fixture-signed-payment";
  let requests = 0;
  await page.addInitScript(({ path, header }) => {
    sessionStorage.setItem("taskroute-native-pending", JSON.stringify({ path, body: '{"accountId":"0.0.3"}', header }));
  }, { path: checkout, header: signature });
  await page.route("**" + checkout, route => {
    expect(route.request().headers()["payment-signature"]).toBe(signature);
    const definitive = ++requests > 1;
    return route.fulfill({ status: 422, json: definitive
      ? { message: "The facilitator rejected this signature.", paymentState: "not-submitted" }
      : { message: "Unable to confirm the original submission." } });
  });
  await page.route("**/api/quote", route => route.fulfill({ json: quote(240_000) }));
  await page.goto("/");
  const retry = page.getByRole("button", { name: "Resume payment confirmation" });
  await retry.click();
  await expect(page.locator("#task")).toBeDisabled();
  await expect(page.getByText(/Retrying here resends the same signed payment/)).toBeVisible();
  await retry.click();
  await expect(page.locator("#task")).toBeEnabled();
  await expect(page.getByText(/Check a new quote when you're ready/)).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("taskroute-native-pending"))).toBeNull();
  await page.locator("#task").fill("Get the BTC/USD price");
  await page.locator("#request form button[type=submit]").click();
  await expect(page.getByRole("button", { name: "Connect wallet to pay" })).toBeVisible();
});

test("declining the MetaMask payment explains the reservation and clears that recovery attempt", async ({ page, context }) => {
  let prepares = 0;
  await installMetaMaskFixture(context, () => "declined");
  await context.route("**/api/quote", route => route.fulfill({ json: quote(240_000) }));
  await context.route("**/api/checkout/" + id + "/evm", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { to, value } });
    expect(route.request().postDataJSON().prepare).toBe(true);
    prepares++;
    return route.fulfill({ json: { to, value, expiresAt: new Date(Date.now() + 90_000).toISOString() } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Connect wallet", exact: true }).first().click();
  await page.getByRole("button", { name: "MetaMask", exact: true }).click();
  await page.locator("#task").fill("Get the BTC/USD price");
  await page.getByRole("button", { name: "Set a budget and deadline" }).click();
  await page.locator("#maxPrice").fill("0.1");
  await page.locator("#request form button[type=submit]").click();
  await page.getByRole("checkbox", { name: /Recover this checkout/ }).check();
  await page.getByRole("button", { name: "Pay 0.02 testnet HBAR" }).click();
  await expect(page.getByText(/declined the MetaMask payment.*reservation expires in about/)).toBeVisible();
  await expect(page.locator("#task")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Retry the same payment" })).toHaveCount(0);
  expect(prepares).toBe(1);
  expect(await page.evaluate(() => ({
    tab: sessionStorage.getItem("taskroute-metamask-pending"),
    device: localStorage.getItem("taskroute-testnet-recovery:v1:" + "00000000-0000-4000-8000-000000000123"),
  }))).toEqual({ tab: null, device: null });
});


test("a confirmed MetaMask failure releases the form while a mismatched hash keeps recovery open", async ({ page }) => {
  let requests = 0;
  const path = "/api/checkout/" + id + "/evm";
  await page.addInitScript(({ path, hash }) => {
    const attempt = { path, header: "", body: JSON.stringify({ hash, secret: "f".repeat(64) }) };
    sessionStorage.setItem("taskroute-metamask-pending", JSON.stringify(attempt));
    const order = path.split("/")[3];
    localStorage.setItem("taskroute-testnet-recovery:v1:" + order,
      JSON.stringify({ access: null, attempt, expires: Date.now() + 36_000 }));
  }, { path, hash });
  await page.route("**" + path, route => {
    expect(route.request().postDataJSON().hash).toBe(hash);
    return route.fulfill({ status: 422, json: ++requests === 1
      ? { message: "This payment reference could not be verified." }
      : { message: "Hedera rejected this transfer. Network fees may apply.", paymentState: "failed-no-transfer" } });
  });
  await page.goto("/");
  const resume = page.getByRole("button", { name: "Resume payment confirmation" });
  await resume.click();
  await expect(page.locator("#task")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Edit transaction hash" })).toBeVisible();
  await resume.click();
  await expect(page.locator("#task")).toBeEnabled();
  await expect(page.getByText(/Network fees may apply/)).toBeVisible();
  expect(await page.evaluate(order => ({
    tab: sessionStorage.getItem("taskroute-metamask-pending"),
    device: localStorage.getItem("taskroute-testnet-recovery:v1:" + order),
  }), id)).toEqual({ tab: null, device: null });
});


test("a stale worker removes the action to start a new payment from an existing quote", async ({ page }) => {
  await page.clock.install();
  let online = true;
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: online }, testnetCheckoutBlocker: online ? null : "worker",
  } }));
  await page.route("**/api/quote", route => route.fulfill({ json: quote(240_000) }));
  await page.goto("/");
  await page.locator("#task").fill("Get the BTC/USD price");
  await page.getByRole("button", { name: "Set a budget and deadline" }).click();
  await page.locator("#maxPrice").fill("0.1");
  await page.getByRole("button", { name: "Check quote", exact: true }).click();
  const pay = page.getByRole("button", { name: "Connect wallet to pay" });
  await expect(pay).toBeVisible();
  online = false;
  await page.clock.runFor(30_500);
  await expect(page.getByText(/The order worker is temporarily unavailable/)).toBeVisible();
  await expect(pay).toHaveCount(0);
  await expect(page.getByText("Checkout is paused for this quote.")).toBeVisible();
  online = true;
  await page.getByRole("button", { name: "Refresh status" }).click();
  await expect(pay).toBeVisible();
});

test("an operator pause keeps price preview and receipt recovery available on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 820 });
  const paymentRequests: string[] = [];
  page.on("request", request => {
    if (request.url().includes("/api/checkout/")) paymentRequests.push(request.url());
  });
  await page.route("**/api/readiness", route => route.fulfill({ json: {
    checkoutAvailable: { testnet: false }, workerReady: { testnet: true }, testnetCheckoutBlocker: "paused",
  } }));
  await page.route("**/api/quote", route => {
    expect(route.request().postDataJSON()).toEqual({ task: "Get the BTC/USD price", network: "hedera:testnet" });
    return route.fulfill({ json: {
      kind: "matched", capabilityId: "market-snapshot", network: "hedera:testnet", capability: "BTC/USD market snapshot",
      estimatedTotal: "0.015", message: "New Testnet checkout is paused.",
    } });
  });
  await page.goto("/");
  await page.locator("#task").fill("Get the BTC/USD price");
  await expect(page.getByText("New paid orders paused", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Preview price", exact: true }).click();
  await expect(page.getByText(/Estimated order total/)).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Connect wallet to pay|Pay )/ })).toHaveCount(0);
  await page.getByText("Open order receipt", { exact: true }).click();
  await expect(page.getByLabel("Choose an order receipt from your checkout")).toBeVisible();
  expect(paymentRequests).toHaveLength(0);
});
