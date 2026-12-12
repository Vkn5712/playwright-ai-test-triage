import { test as base, expect } from "@playwright/test";
import { CartPage, CheckoutPage, InventoryPage, LoginPage } from "./pages.ts";

export const PASSWORD = "secret_sauce";

type Diagnostics = {
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
};

type Fixtures = {
  diagnostics: Diagnostics;
  loginPage: LoginPage;
  inventoryPage: InventoryPage;
  cartPage: CartPage;
  checkoutPage: CheckoutPage;
};

export const test = base.extend<Fixtures>({
  // Runs for every UI test: records what the browser reported, and attaches it when the test
  // fails, so a person (or the AI triage) can tell a product bug from a test bug.
  diagnostics: [
    async ({ page }, use, testInfo) => {
      const diagnostics: Diagnostics = { consoleErrors: [], pageErrors: [], failedRequests: [] };
      page.on("console", (msg) => {
        if (msg.type() === "error") diagnostics.consoleErrors.push(msg.text().slice(0, 500));
      });
      page.on("pageerror", (error) => diagnostics.pageErrors.push(String(error).slice(0, 500)));
      page.on("requestfailed", (req) =>
        diagnostics.failedRequests.push(`${req.method()} ${req.url()} - ${req.failure()?.errorText}`),
      );
      page.on("response", (res) => {
        if (res.status() >= 400) diagnostics.failedRequests.push(`${res.request().method()} ${res.url()} - ${res.status()}`);
      });

      await use(diagnostics);

      if (testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach("diagnostics", {
          body: JSON.stringify(diagnostics, null, 2),
          contentType: "application/json",
        });
      }
    },
    { auto: true },
  ],
  loginPage: async ({ page }, use) => use(new LoginPage(page)),
  inventoryPage: async ({ page }, use) => use(new InventoryPage(page)),
  cartPage: async ({ page }, use) => use(new CartPage(page)),
  checkoutPage: async ({ page }, use) => use(new CheckoutPage(page)),
});

export { expect };
