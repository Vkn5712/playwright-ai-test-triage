import { expect, test } from "@playwright/test";

// API checks with Playwright's request fixture (no browser), against DummyJSON.

test("a product by id has the expected fields", async ({ request }) => {
  const response = await request.get("/products/1");
  expect(response.status()).toBe(200);

  const product = await response.json();
  expect(product).toMatchObject({ id: 1, title: expect.any(String), price: expect.any(Number) });
  expect(product.price).toBeGreaterThan(0);
});

test("search only returns products that mention the term", async ({ request }) => {
  const response = await request.get("/products/search", { params: { q: "phone", limit: 50 } });
  expect(response.ok()).toBeTruthy();

  const { products } = await response.json();
  expect(products.length).toBeGreaterThan(0);
  for (const p of products) {
    expect(`${p.title} ${p.description}`.toLowerCase()).toContain("phone");
  }
});

test("a login token identifies the same user", async ({ request }) => {
  const login = await request.post("/auth/login", {
    data: { username: "emilys", password: "emilyspass", expiresInMins: 5 },
  });
  expect(login.status()).toBe(200);
  const { accessToken, id } = await login.json();

  const me = await request.get("/auth/me", { headers: { Authorization: `Bearer ${accessToken}` } });
  expect(me.status()).toBe(200);
  expect((await me.json()).id).toBe(id);
});

test("an unknown product returns 404 with a message", async ({ request }) => {
  const response = await request.get("/products/99999");
  expect(response.status()).toBe(404);
  expect((await response.json()).message).toBe("Product with id '99999' not found");
});
