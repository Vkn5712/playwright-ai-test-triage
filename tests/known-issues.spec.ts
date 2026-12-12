import { expect, PASSWORD, test } from "./fixtures.ts";

/**
 * Swag Labs ships deliberately broken users. These tests assert what a working store should do,
 * so they fail for real reasons. They are kept out of the main run and used to exercise the
 * failure triage (npm run test:known-issues).
 */
test.describe("known issues @known-issue", () => {
  test.beforeEach(async ({ loginPage }) => {
    await loginPage.open();
  });

  test("problem_user: sorting by price, low to high, orders the products", async ({ loginPage, inventoryPage }) => {
    await loginPage.login("problem_user", PASSWORD);
    await inventoryPage.sortBy("lohi");

    const prices = await inventoryPage.priceValues();
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
  });

  test("problem_user: each product shows its own image", async ({ loginPage, inventoryPage }) => {
    await loginPage.login("problem_user", PASSWORD);
    await expect(inventoryPage.images).toHaveCount(6);

    const sources = await inventoryPage.images.evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).src));
    expect(new Set(sources).size).toBe(6);
  });

  test("problem_user: the last name typed at checkout is kept", async ({ loginPage, inventoryPage, cartPage, checkoutPage }) => {
    await loginPage.login("problem_user", PASSWORD);
    await inventoryPage.add("Sauce Labs Backpack");
    await inventoryPage.cartLink.click();
    await cartPage.checkout();
    await checkoutPage.fill("Asha", "Menon", "560001");

    await expect(checkoutPage.lastName).toHaveValue("Menon");
  });

  test("error_user: finishing checkout confirms the order", async ({ loginPage, inventoryPage, cartPage, checkoutPage }) => {
    await loginPage.login("error_user", PASSWORD);
    await inventoryPage.add("Sauce Labs Backpack");
    await inventoryPage.cartLink.click();
    await cartPage.checkout();
    await checkoutPage.firstName.fill("Asha");
    await checkoutPage.postalCode.fill("560001");
    await checkoutPage.continueButton.click();
    await checkoutPage.finishButton.click();

    await expect(checkoutPage.completeHeader).toHaveText("Thank you for your order!");
  });
});
