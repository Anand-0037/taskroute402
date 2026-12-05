import { defineConfig } from "@playwright/test";

const origin = "http://127.0.0.1:4342";

export default defineConfig({
  testDir: "./scripts/browser",
  workers: 1,
  timeout: 30_000,
  globalTimeout: 120_000,
  use: {
    baseURL: origin,
    browserName: "chromium",
  },
  webServer: {
    command: "npm run start -- -H 127.0.0.1 -p 4342",
    url: origin + "/llms.txt",
    reuseExistingServer: false,
    env: { DATABASE_URL: "", HEDERA_SELLER_ACCOUNT_ID: "", ORDER_ACCESS_SECRET: "", TASKROUTE_CHECKOUT_UPSTREAM: "" },
  },
});
