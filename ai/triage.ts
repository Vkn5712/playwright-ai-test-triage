import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { startObservation } from "@langfuse/tracing";
import { z } from "zod";
import { tracedCall } from "./llm.ts";

/** What the reporter knows about one failed (or flaky) test. */
export type FailureReport = {
  title: string;
  project: string;
  location: string;
  outcome: "unexpected" | "flaky";
  attempts: number;
  errors: string[];
  steps: string[];
  diagnostics?: { consoleErrors: string[]; pageErrors: string[]; failedRequests: string[] };
  screenshotPath?: string;
};

export const TriageSchema = z.object({
  category: z.enum(["product-bug", "test-bug", "environment", "flaky", "unclear"]),
  confidence: z.enum(["low", "medium", "high"]),
  summary: z.string().describe("One or two sentences: what most likely went wrong, in plain words."),
  evidence: z.array(z.string()).describe("Specific facts from the failure data that support the verdict."),
  nextStep: z.string().describe("The single most useful thing a tester should do next."),
});

export type Triage = z.infer<typeof TriageSchema> & { source: "claude" | "rules"; note?: string };

const MODEL = process.env.TRIAGE_MODEL || "claude-opus-5-5";

const SYSTEM = `You triage failed automated UI and API tests for a QA team.
For each failure, decide the most likely category:
- product-bug: the application behaved wrongly (wrong data, broken feature, JavaScript errors in the page).
- test-bug: the test itself is wrong (bad locator, wrong expectation, missing wait, bad test data).
- environment: infrastructure or network problems (DNS, timeouts reaching the site, 5xx from a dependency, browser crash).
- flaky: the test failed and then passed on retry with no sign of a real defect.
- unclear: the evidence does not support any category.
Base every claim on the error message, steps, browser diagnostics and screenshot you are given; do not invent facts.
Prefer "unclear" with low confidence to a confident guess. Keep the summary short and concrete.`;

let client: Anthropic | null | undefined;
let unavailableReason = "";

function claude(): Anthropic | null {
  if (client !== undefined) return client;
  if (process.env.TRIAGE_AI === "off") {
    unavailableReason = "AI triage turned off (TRIAGE_AI=off)";
    return (client = null);
  }
  // CI passes an empty string when the secret isn't set; let the SDK look for other credentials.
  if (process.env.ANTHROPIC_API_KEY !== undefined && process.env.ANTHROPIC_API_KEY.trim() === "") {
    delete process.env.ANTHROPIC_API_KEY;
  }
  try {
    // Retries happen in tracedCall, one traced attempt at a time.
    client = new Anthropic({ maxRetries: 0, timeout: Number(process.env.LLM_TIMEOUT_MS) || 120_000 });
  } catch (error) {
    unavailableReason = `no Claude credentials (${(error as Error).message.split("\n")[0]})`;
    client = null;
  }
  return client;
}

/** For tests: forget the cached client so the next call reads the environment again. */
export function resetClaudeClient(): void {
  client = undefined;
  unavailableReason = "";
}

/**
 * Triage with Claude when credentials are available; otherwise, or on any API problem, with rules.
 * Each failure becomes a Langfuse trace: a "triage" span with the verdict, and one generation per
 * Claude attempt underneath it.
 */
export async function triage(failure: FailureReport): Promise<Triage> {
  const span = startObservation("triage", {
    input: { test: `${failure.project} > ${failure.title}`, location: failure.location, outcome: failure.outcome,
             error: failure.errors[0]?.split("\n")[0] },
    metadata: { project: failure.project, attempts: failure.attempts },
  });
  const result = await triageWithClaude(failure, span);
  span.update({
    output: { category: result.category, confidence: result.confidence, summary: result.summary },
    metadata: { source: result.source, note: result.note },
    ...(result.source === "rules" && result.note && claude() ? { level: "WARNING" as const, statusMessage: result.note } : {}),
  }).end();
  return result;
}

async function triageWithClaude(failure: FailureReport, span: ReturnType<typeof startObservation>): Promise<Triage> {
  const api = claude();
  if (!api) return { ...ruleTriage(failure), note: unavailableReason };

  try {
    const content: Anthropic.Beta.BetaContentBlockParam[] = [
      { type: "text", text: `Triage this test failure.\n\n${JSON.stringify(failure, null, 2)}` },
    ];
    let screenshotBytes = 0;
    if (failure.screenshotPath && fs.existsSync(failure.screenshotPath)) {
      const png = fs.readFileSync(failure.screenshotPath);
      if (png.length < 4_000_000) {
        screenshotBytes = png.length;
        content.unshift({ type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } });
      }
    }

    const { message, record } = await tracedCall({
      name: "claude.triage",
      model: MODEL,
      parent: span,
      // The trace shows the failure data, not the base64 screenshot.
      input: { system: SYSTEM, failure, screenshot: screenshotBytes ? `${Math.round(screenshotBytes / 1024)} KB PNG` : "none" },
      modelParameters: { max_tokens: 16000, effort: "medium" },
      summarize: (m) => textOf(m),
      // create(), not parse(): parse() wraps the response in a plain promise and loses the request
      // id. The structured-outputs beta is the one parse() would add; the JSON is validated below.
      send: () => api.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        // If the model declines, the API retries on a fallback model it chooses by refusal category.
        betas: ["server-side-fallback-2026-07-01", "structured-outputs-2025-12-15"],
        fallbacks: "default",
        output_config: { effort: "medium", format: betaZodOutputFormat(TriageSchema) },
        system: SYSTEM,
        messages: [{ role: "user", content }],
      }),
    });

    if (!message) {
      return { ...ruleTriage(failure), note: `Claude not used: ${record.error}` };
    }
    if (message.stop_reason === "refusal") {
      return { ...ruleTriage(failure), note: "Claude declined to answer (stop_reason: refusal)" };
    }
    const verdict = TriageSchema.safeParse(parseJson(textOf(message)));
    if (!verdict.success) {
      return { ...ruleTriage(failure), note: `Claude's answer did not match the schema (stop_reason: ${message.stop_reason})` };
    }
    const retried = record.attempts > 1 ? `, after ${record.attempts} attempts` : "";
    return { ...verdict.data, source: "claude", note: `model: ${message.model}${retried}` };
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
      unavailableReason = `Claude credentials were rejected (${error.status})`;
      client = null;
    } else if (error instanceof Anthropic.APIError) {
      return { ...ruleTriage(failure), note: `Claude API error ${error.status}: ${error.message.slice(0, 200)}` };
    } else {
      unavailableReason = `Claude unavailable (${(error as Error).message.split("\n")[0]})`;
      client = null;
    }
    return { ...ruleTriage(failure), note: unavailableReason };
  }
}

function textOf(message: Anthropic.Beta.BetaMessage): string {
  return message.content.map((b) => (b.type === "text" ? b.text : "")).join("");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A transparent, deterministic fallback, so CI gives a useful first read even without an API key. */
export function ruleTriage(f: FailureReport): Triage {
  const error = f.errors.join("\n");
  const d = f.diagnostics ?? { consoleErrors: [], pageErrors: [], failedRequests: [] };
  const consoleErrors = d.consoleErrors.filter((m) => !NOISE.some((pattern) => pattern.test(m)));
  const appErrors = [...d.pageErrors, ...consoleErrors];
  const serverErrors = d.failedRequests.filter((r) => /\s5\d\d$|net::ERR|NS_ERROR/.test(r));
  const mismatch = expectedVsReceived(error);

  if (f.outcome === "flaky") {
    return verdict("flaky", "medium", "Failed, then passed on retry.", [`Passed on attempt ${f.attempts}`, firstLine(error)],
      "Run it repeatedly (--repeat-each=20) to measure how often it fails, then look for a missing wait or shared state.");
  }
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|net::ERR_|NS_ERROR_|browser has been closed|Target crashed/i.test(error) || serverErrors.length) {
    return verdict("environment", "medium", "The site or network could not be reached properly.", [firstLine(error), ...serverErrors.slice(0, 3)],
      "Check the site and the network from the CI runner, then re-run.");
  }
  if (/element\(s\) not found|resolved to 0 elements/i.test(error) && !mismatch && appErrors.length === 0) {
    return verdict("test-bug", "low", "An element the test looks for was missing or ambiguous, with no errors from the app.", [firstLine(error)],
      "Open the trace, check the locator against the page at that step, and check whether the page changed.");
  }
  if (d.pageErrors.length) {
    return verdict("product-bug", "medium", "The page threw an uncaught JavaScript error during the test.",
      [firstLine(error), ...d.pageErrors.slice(0, 3).map((e) => `Uncaught: ${e}`)],
      "Reproduce by hand with the browser console open, and file a bug with the error and steps.");
  }
  if (/strict mode violation|resolved to \d+ elements/i.test(error)) {
    return verdict("test-bug", "medium", "The locator matched more than one element.", [firstLine(error)],
      "Make the locator specific to one element.");
  }
  if (mismatch || /expect\(.*\)\.(toEqual|toBe|toHaveText|toHaveValue|toHaveCount|toContain)/i.test(error)) {
    return verdict("product-bug", "low", "The app showed a different result from the one the test expects.",
      [firstLine(error), mismatch, ...consoleErrors.slice(0, 2).map((e) => `Console: ${e}`)].filter((e): e is string => !!e),
      "Confirm the expected behaviour in the requirements, then reproduce by hand before filing a bug.");
  }
  if (appErrors.length) {
    return verdict("product-bug", "low", "The page logged errors while the test ran.", [firstLine(error), ...appErrors.slice(0, 3)],
      "Reproduce by hand with the browser console open.");
  }
  return verdict("unclear", "low", "The failure doesn't match a known pattern.", [firstLine(error)], "Open the trace and step through it.");
}

function verdict(category: Triage["category"], confidence: Triage["confidence"], summary: string, evidence: string[], nextStep: string): Triage {
  return { category, confidence, summary, evidence: evidence.filter(Boolean), nextStep, source: "rules" };
}

/** Console messages that browsers or the site log on every page; they say nothing about a failure. */
// "Failed to load resource" has no URL; the same failure is in failedRequests with its URL.
const NOISE = [/Permissions policy violation/i, /favicon\.ico/i, /DevTools/i, /Failed to load resource/i];

/** Pulls "Expected: X / Received: Y" out of a Playwright assertion message. */
function expectedVsReceived(error: string): string | undefined {
  const expected = error.match(/^\s*Expected:\s*(.+)$/m)?.[1];
  const received = error.match(/^\s*Received:\s*(.+)$/m)?.[1];
  return expected && received ? `Expected ${expected.trim()}, received ${received.trim()}` : undefined;
}

function firstLine(text: string): string {
  return text.split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 300) ?? "";
}
