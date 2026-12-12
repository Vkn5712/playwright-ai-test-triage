# Playwright Tests with AI-Assisted Triage

[![playwright](https://github.com/Vkn5712/playwright-ai-test-triage/actions/workflows/playwright.yml/badge.svg)](https://github.com/Vkn5712/playwright-ai-test-triage/actions/workflows/playwright.yml)

Playwright + TypeScript tests for a web store ([Swag Labs](https://www.saucedemo.com)) and a REST
API ([DummyJSON](https://dummyjson.com)), plus two ways of using AI to cut repetitive testing work:

1. **Failure triage.** A custom Playwright reporter collects the evidence for every failed or flaky
   test: the error, the steps, a screenshot, and the browser's console errors, page errors and failed
   requests. It asks Claude for a first verdict (product bug, test bug, environment or flaky), with
   evidence and a next step. The verdicts go to `triage-report/triage.md` and the GitHub Actions job
   summary.
2. **Test-case drafting.** `npm run draft-tests -- stories/promo-code.md` turns a user story into
   draft test cases and a list of questions for the product owner. The draft is marked as needing
   review, with a checklist.

In both, AI gives a first read and a person decides. The triage doesn't change test results, and
the drafts aren't automated until someone has reviewed them.

## The tests

| Suite | Runs on | Tests |
|---|---|---|
| Storefront (`storefront.spec.ts`) | Chromium, Firefox, WebKit | Sign-in, locked account, price sort, cart badge, checkout totals and 8% tax, checkout validation |
| API (`api.spec.ts`) | Playwright `request`, no browser | Product fields, search relevance, token to identity, 404 |
| Known issues (`known-issues.spec.ts`) | Chromium | Four real bugs in Swag Labs' deliberately broken users. These fail on purpose, to feed the triage |

Page objects live in [`tests/pages.ts`](tests/pages.ts), and locators use the site's `data-test`
attributes. An automatic fixture ([`tests/fixtures.ts`](tests/fixtures.ts)) records console errors,
uncaught page errors and failed requests for every test, and attaches them when a test fails.

## Triage example

From a real run of the known-issues suite with the rule-based triage:

| Test | Verdict | Evidence |
|---|---|---|
| problem_user: sorting by price orders the products | product-bug (low) | Received order doesn't match sorted order |
| problem_user: each product shows its own image | product-bug (low) | Expected 6 distinct images, received 1 |
| problem_user: last name typed at checkout is kept | product-bug (low) | Expected "Menon", received "" |
| error_user: finishing checkout confirms the order | product-bug (medium) | Uncaught `TypeError: Da.cesetRart is not a function` |

With Claude, the same report is sent together with the failure screenshot, and the verdict comes
back as validated JSON with the evidence it relied on.

### How the triage works

- [`ai/triage-reporter.ts`](ai/triage-reporter.ts) is a Playwright reporter. When the run ends, it
  builds a report for each failed or flaky test (at most `TRIAGE_MAX_FAILURES`, default 10).
- [`ai/triage.ts`](ai/triage.ts) sends that report, with the failure screenshot, to Claude
  (`claude-opus-5-5`) through the Anthropic TypeScript SDK. It asks for a structured answer that is
  validated against a Zod schema: category, confidence, summary, evidence and next step.
  Server-side fallbacks are on, so if the model declines a request the API retries it on a
  fallback model.
- **Without Claude credentials**, or if the API call fails, the same report goes through a
  rule-based triage instead. CI therefore always produces a triage, and nothing is billed until a
  key is added. The rules also ignore console noise that appears on every page.

## Running it

Needs Node.js 22.18 or later.

```bash
npm ci
npx playwright install            # or use an installed browser: PW_CHANNEL=chrome
npm test                          # storefront on 3 browsers + API
npm run test:known-issues         # the deliberately failing suite, then see triage-report/triage.md
npm run typecheck
```

**To turn on Claude:** run `ant auth login`, or set `ANTHROPIC_API_KEY`. In GitHub Actions, add an
`ANTHROPIC_API_KEY` repository secret. Each triaged failure is one API call, with a screenshot.
Use `TRIAGE_AI=off` to force the rule-based triage, and `TRIAGE_MODEL` to choose another model.

```bash
npm run draft-tests -- stories/promo-code.md     # needs Claude credentials; writes drafts/promo-code.md
```

## Layout

```
tests/
├── pages.ts               page objects
├── fixtures.ts            page-object fixtures + automatic browser diagnostics
├── storefront.spec.ts     UI tests (3 browsers)
├── api.spec.ts            API tests
└── known-issues.spec.ts   real bugs, used to exercise triage
ai/
├── triage.ts              Claude triage with a rule-based fallback
├── triage-reporter.ts     Playwright reporter that runs the triage and writes the report
└── draft-tests.ts         user story -> draft test cases + questions
stories/promo-code.md      example user story
```

Built with Claude Code as a pair programmer.
