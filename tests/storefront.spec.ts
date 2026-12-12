import { expect, PASSWORD, test } from "./fixtures.ts";

test.describe("Swag Labs storefront", () => {
  test.beforeEach(async ({ loginPage }) => {
    await loginPage.open();
  });

  test("a standard user signs in and sees six products", async ({ loginPage, inventoryPage, page }) => {
    await loginPage.login("standard_user", PASSWORD);

    await expect(page).toHaveURL(/inventory\.html$/);
    await expect(inventoryPage.items).toHaveCount(6);
  });

  test("a locked-out user is refused with a reason", async ({ loginPage }) => {
    await loginPage.login("locked_out_user", PASSWORD);

    await expect(loginPage.error).toHaveText("Epic sadface: Sorry, this user has been locked out.");
  });

  test("sorting by price, low to high, orders the products", async ({ loginPage, inventoryPage }) => {
    await loginPage.login("standard_user", PASSWORD);
    await inventoryPage.sortBy("lohi");

    const prices = await inventoryPage.priceValues();
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
  });

  test("the cart badge follows items added and removed", async ({ loginPage, inventoryPage }) => {
    await loginPage.login("standard_user", PASSWORD);
    await inventoryPage.add("Sauce Labs Backpack");
    await inventoryPage.add("Sauce Labs Bike Light");
    await expect(inventoryPage.cartBadge).toHaveText("2");

    await inventoryPage.remove("Sauce Labs Backpack");
    await expect(inventoryPage.cartBadge).toHaveText("1");
  });

  test("checkout totals add up to item prices plus 8% tax", async ({ loginPage, inventoryPage, cartPage, checkoutPage }) => {
    await loginPage.login("standard_user", PASSWORD);
    const items = ["Sauce Labs Fleece Jacket", "Sauce Labs Onesie"];
    let expectedSubtotal = 0;
    for (const item of items) {
      expectedSubtotal += await inventoryPage.priceOf(item);
      await inventoryPage.add(item);
    }
    await inventoryPage.cartLink.click();
    await expect(cartPage.names).toHaveText(items);
    await cartPage.checkout();
    await checkoutPage.fill("Asha", "Menon", "560001");
    await checkoutPage.continueButton.click();

    const { subtotal, tax, total } = await checkoutPage.amounts();
    expect(subtotal).toBeCloseTo(expectedSubtotal, 2);
    expect(tax).toBeCloseTo(Math.round(expectedSubtotal * 8) / 100, 2);
    expect(total).toBeCloseTo(subtotal + tax, 2);

    await checkoutPage.finishButton.click();
    await expect(checkoutPage.completeHeader).toHaveText("Thank you for your order!");
  });

  test("checkout refuses to continue without a postal code", async ({ loginPage, inventoryPage, cartPage, checkoutPage }) => {
    await loginPage.login("standard_user", PASSWORD);
    await inventoryPage.add("Sauce Labs Bolt T-Shirt");
    await inventoryPage.cartLink.click();
    await cartPage.checkout();
    await checkoutPage.fill("Asha", "Menon", "");
    await checkoutPage.continueButton.click();

    await expect(checkoutPage.error).toHaveText("Error: Postal Code is required");
  });
});
