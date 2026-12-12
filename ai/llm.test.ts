import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { callRecords, llmStats, renderStats, resetLlmState } from "./llm.ts";
import { initTracing, shutdownTracing } from "./telemetry.ts";
import { startMockAnthropic, type MockServer, type MockStep } from "./testing/mock-anthropic.ts";
import { resetClaudeClient, triage, type FailureReport } from "./triage.ts";

const FAILURE: FailureReport = {
  title: "cart > removing an item updates the badge",
  project: "chromium",
  location: "tests/storefront.spec.ts:42",
  outcome: "unexpected",
  attempts: 1,
  errors: ["Error: expect(locator).toHaveText(expected) failed\n\nExpected: \"1\"\nReceived: \"2\""],
  steps: ["click Remove", "FAILED expect toHaveText"],
  diagnostics: { consoleErrors: [], pageErrors: ["TypeError: Cannot read properties of undefined (reading 'id')"], failedRequests: [] },
};

const spans = new InMemorySpanExporter();
let mock: MockServer | undefined;
const waits: number[] = [];

async function withMock(script: MockStep[], then?: MockStep) {
  await mock?.close();
  mock = await startMockAnthropic(script, then);
  process.env.ANTHROPIC_BASE_URL = mock.url;
  process.env.ANTHROPIC_API_KEY = "test-key-for-the-mock";
  resetClaudeClient();
}

const attrs = (name: string) => spans.getFinishedSpans().filter((s) => s.name.startsWith(name)).map((s) => s.attributes);

describe("Claude calls: retries, budgets, tracing", () => {
  before(() => {
    delete process.env.LANGFUSE_PUBLIC_KEY;
    initTracing([new SimpleSpanProcessor(spans)]);
  });

  beforeEach(() => {
    spans.reset();
    waits.length = 0;
    resetLlmState({ maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5, maxRetryAfterMs: 5_000 });
  });

  after(async () => {
    await mock?.close();
    await shutdownTracing();
  });

  test("a good answer becomes a Claude verdict, with tokens and request id recorded", async () => {
    await withMock([{ usage: { input_tokens: 1500, output_tokens: 200, cache_read_input_tokens: 300 } }]);
    const result = await triage(FAILURE);

    assert.equal(result.source, "claude");
    assert.equal(result.category, "product-bug");
    const [r] = callRecords();
    assert.equal(r.outcome, "ok");
    assert.equal(r.attempts, 1);
    assert.equal(r.inputTokens, 1500);
    assert.equal(r.cacheReadTokens, 300);
    assert.deepEqual(r.requestIds, ["req_mock_1"]);
    // The request asked for structured output with the fallback beta, as the real call does.
    const body = mock!.requests[0].body;
    assert.equal(body.model, "claude-opus-5-5");
    assert.equal(body.output_config.effort, "medium");
    assert.equal(body.output_config.format.type, "json_schema");
  });

  test("every attempt is a Langfuse generation inside a triage span", async () => {
    await withMock([{ status: 529 }, {}]);
    await triage(FAILURE);

    const [triageSpan] = attrs("triage");
    const generations = attrs("claude.triage");
    assert.equal(generations.length, 2);
    assert.equal(generations[0]["langfuse.observation.type"], "generation");
    assert.equal(generations[0]["langfuse.observation.level"], "WARNING");
    assert.match(String(generations[0]["langfuse.observation.status_message"]), /^529 overloaded/);
    assert.equal(generations[1]["langfuse.observation.model.name"], "claude-opus-5-5");
    const usage = JSON.parse(String(generations[1]["langfuse.observation.usage_details"]));
    assert.deepEqual(usage, { input: 1200, output: 180, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    const costs = JSON.parse(String(generations[1]["langfuse.observation.cost_details"]));
    assert.equal(costs.total, (1200 * 4 + 180 * 20) / 1e6);
    // The screenshot never goes into the trace; the failure data does.
    assert.match(String(generations[1]["langfuse.observation.input"]), /removing an item/);
    assert.match(String(triageSpan["langfuse.observation.output"]), /product-bug/);

    const all = spans.getFinishedSpans();
    const parent = all.find((s) => s.name === "triage")!;
    for (const g of all.filter((s) => s.name.startsWith("claude.triage"))) {
      assert.equal(g.parentSpanContext?.spanId, parent.spanContext().spanId);
    }
  });

  test("429 waits exactly as long as retry-after says, then succeeds", async () => {
    await withMock([{ status: 429, headers: { "retry-after": "1" } }, {}]);
    const started = Date.now();
    const result = await triage(FAILURE);

    assert.equal(result.source, "claude");
    assert.match(result.note ?? "", /after 2 attempts/);
    const [r] = callRecords();
    assert.equal(r.rateLimited, 1);
    assert.equal(r.retryReasons.length, 1);
    assert.ok(mock!.requests[1].at - mock!.requests[0].at >= 950, "second request came before retry-after");
    assert.ok(Date.now() - started >= 950);
  });

  test("a retry-after longer than the run will wait gives up at once and falls back to rules", async () => {
    await withMock([{ status: 429, headers: { "retry-after": "3600" } }]);
    const result = await triage(FAILURE);

    assert.equal(result.source, "rules");
    assert.match(result.note ?? "", /retry-after 3600s is longer than this run will wait/);
    assert.equal(mock!.requests.length, 1);
    assert.equal(attrs("claude.triage")[0]["langfuse.observation.level"], "ERROR");
  });

  test("persistent overload: gives up after the last attempt and falls back to rules", async () => {
    await withMock([], { status: 529 });
    const result = await triage(FAILURE);

    assert.equal(result.source, "rules");
    assert.equal(result.category, "product-bug");          // the rules still read the page error
    assert.match(result.note ?? "", /529 overloaded.*gave up after 3 attempts/);
    assert.equal(mock!.requests.length, 3);
    const levels = attrs("claude.triage").map((a) => a["langfuse.observation.level"]);
    assert.deepEqual(levels, ["WARNING", "WARNING", "ERROR"]);
  });

  test("a bad request is not retried", async () => {
    await withMock([{ status: 400 }]);
    const result = await triage(FAILURE);

    assert.equal(result.source, "rules");
    assert.match(result.note ?? "", /Claude API error 400/);
    assert.equal(mock!.requests.length, 1);
  });

  test("the token budget stops further calls in the same run", async () => {
    resetLlmState({ tokenBudget: 2_000 });
    await withMock([], { usage: { input_tokens: 1800, output_tokens: 300 } });
    const first = await triage(FAILURE);
    const second = await triage(FAILURE);

    assert.equal(first.source, "claude");
    assert.equal(second.source, "rules");
    assert.match(second.note ?? "", /token budget used up \(2100 of 2000/);
    assert.equal(mock!.requests.length, 1);
    assert.equal(llmStats().skipped, 1);
  });

  test("the call limit caps calls per run", async () => {
    resetLlmState({ maxCalls: 2 });
    await withMock([]);
    for (let i = 0; i < 4; i++) await triage(FAILURE);
    assert.equal(mock!.requests.length, 2);
    assert.equal(llmStats().skipped, 2);
  });

  test("p95 latency is checked against its target", async () => {
    resetLlmState({ p95TargetMs: 500 });
    await withMock([{}, {}, { delayMs: 700 }]);
    for (let i = 0; i < 3; i++) await triage(FAILURE);

    const s = llmStats();
    assert.equal(s.calls, 3);
    assert.ok(s.latencyMs.p95 >= 700, `p95 was ${s.latencyMs.p95}`);
    assert.equal(s.p95Met, false);
    assert.match(renderStats(s), /p95 latency .* is over the 0\.50 s target/);
  });

  test("a refusal is recorded and the rules answer instead", async () => {
    await withMock([{ stopReason: "refusal", text: "" }]);
    const result = await triage(FAILURE);
    assert.equal(result.source, "rules");
    assert.equal(llmStats().refusals, 1);
    assert.equal(attrs("claude.triage")[0]["langfuse.observation.level"], "WARNING");
  });
});
