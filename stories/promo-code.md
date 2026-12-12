# User story: apply a promo code at checkout

**As a** shopper
**I want to** enter a promo code on the checkout overview page
**So that** I get the discount the code promises before I pay

## Acceptance criteria

1. The checkout overview page has a "Promo code" field and an "Apply" button.
2. A valid code applies its discount to the item total, and the page shows the discount as its own line.
3. Tax is calculated on the item total after the discount.
4. An expired or unknown code shows "This code can't be used" and changes nothing.
5. Only one code can be applied per order; applying a second code replaces the first.
6. Codes are not case-sensitive.

## Codes available for testing

| Code | Discount | Valid until |
|---|---|---|
| SAVE10 | 10% off the item total | 31 Dec 2026 |
| FLAT5 | $5.00 off orders over $20.00 | 31 Dec 2026 |
| SUMMER25 | 25% off | expired 30 Sep 2026 |
