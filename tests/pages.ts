import { expect, type Locator, type Page } from "@playwright/test";

/** Page objects. Locators use Swag Labs' data-test attributes (testIdAttribute in the config). */

export class LoginPage {
  readonly username: Locator;
  readonly password: Locator;
  readonly loginButton: Locator;
  readonly error: Locator;

  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
    this.username = page.getByTestId("username");
    this.password = page.getByTestId("password");
    this.loginButton = page.getByTestId("login-button");
    this.error = page.getByTestId("error");
  }

  async open() {
    await this.page.goto("/");
  }

  async login(username: string, password: string) {
    await this.username.fill(username);
    await this.password.fill(password);
    await this.loginButton.click();
  }
}

export class InventoryPage {
  readonly items: Locator;
  readonly names: Locator;
  readonly prices: Locator;
  readonly images: Locator;
  readonly sort: Locator;
  readonly cartBadge: Locator;
  readonly cartLink: Locator;

  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
    this.items = page.getByTestId("inventory-item");
    this.names = page.getByTestId("inventory-item-name");
    this.prices = page.getByTestId("inventory-item-price");
    this.images = page.locator("img.inventory_item_img");
    this.sort = page.getByTestId("product-sort-container");
    this.cartBadge = page.getByTestId("shopping-cart-badge");
    this.cartLink = page.getByTestId("shopping-cart-link");
  }

  async priceValues(): Promise<number[]> {
    return (await this.prices.allTextContents()).map((p) => Number(p.replace("$", "")));
  }

  item(name: string): Locator {
    return this.items.filter({ has: this.page.getByTestId("inventory-item-name").getByText(name, { exact: true }) });
  }

  async add(name: string) {
    await this.item(name).getByRole("button", { name: "Add to cart" }).click();
  }

  async remove(name: string) {
    await this.item(name).getByRole("button", { name: "Remove" }).click();
  }

  async priceOf(name: string): Promise<number> {
    return Number((await this.item(name).getByTestId("inventory-item-price").textContent())!.replace("$", ""));
  }

  async sortBy(value: "az" | "za" | "lohi" | "hilo") {
    await this.sort.selectOption(value);
  }
}

export class CartPage {
  readonly names: Locator;
  readonly checkoutButton: Locator;

  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
    this.names = page.getByTestId("inventory-item-name");
    this.checkoutButton = page.getByTestId("checkout");
  }

  async checkout() {
    await this.checkoutButton.click();
  }
}

export class CheckoutPage {
  readonly firstName: Locator;
  readonly lastName: Locator;
  readonly postalCode: Locator;
  readonly continueButton: Locator;
  readonly error: Locator;
  readonly subtotal: Locator;
  readonly tax: Locator;
  readonly total: Locator;
  readonly finishButton: Locator;
  readonly completeHeader: Locator;

  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
    this.firstName = page.getByTestId("firstName");
    this.lastName = page.getByTestId("lastName");
    this.postalCode = page.getByTestId("postalCode");
    this.continueButton = page.getByTestId("continue");
    this.error = page.getByTestId("error");
    this.subtotal = page.getByTestId("subtotal-label");
    this.tax = page.getByTestId("tax-label");
    this.total = page.getByTestId("total-label");
    this.finishButton = page.getByTestId("finish");
    this.completeHeader = page.getByTestId("complete-header");
  }

  async fill(first: string, last: string, postal: string) {
    await this.firstName.fill(first);
    await this.lastName.fill(last);
    await this.postalCode.fill(postal);
  }

  static amount(label: string | null): number {
    return Number(label!.slice(label!.indexOf("$") + 1));
  }

  async amounts() {
    await expect(this.total).toBeVisible();
    return {
      subtotal: CheckoutPage.amount(await this.subtotal.textContent()),
      tax: CheckoutPage.amount(await this.tax.textContent()),
      total: CheckoutPage.amount(await this.total.textContent()),
    };
  }
}
