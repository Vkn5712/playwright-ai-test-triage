import { defineConfig, devices } from "@playwright/test";

// Set PW_CHANNEL=chrome (or msedge) to use an installed browser instead of Playwright's own Chromium.
const channel = process.env.PW_CHANNEL || undefined;

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: [
    ["list"],
    ["html", { open: "never" }],
    // Triage every failure: with Claude when credentials are set, with rules otherwise.
    ["./ai/triage-reporter.ts"],
  ],
  use: {
    baseURL: "https://www.saucedemo.com",
    testIdAttribute: "data-test",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "chromium", testMatch: /storefront\.spec\.ts/, use: { ...devices["Desktop Chrome"], channel } },
    { name: "firefox", testMatch: /storefront\.spec\.ts/, use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", testMatch: /storefront\.spec\.ts/, use: { ...devices["Desktop Safari"] } },
    { name: "api", testMatch: /api\.spec\.ts/, use: { baseURL: "https://dummyjson.com" } },
    // Tests that fail because of real bugs in Swag Labs' deliberately broken users.
    // Run on their own (npm run test:known-issues) to exercise the triage.
    { name: "known-issues", testMatch: /known-issues\.spec\.ts/, use: { ...devices["Desktop Chrome"], channel } },
  ],
});
