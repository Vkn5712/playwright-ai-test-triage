/**
 * End-to-end check that traces really arrive in Langfuse, run in CI against a self-hosted
 * Langfuse (docker compose) and the mock Anthropic API:
 *
 *   1. Triage two failures. The mock answers the first with 429 (retry-after: 1 s) then success,
 *      the second with 529 (overloaded) then success.
 *   2. Flush the spans, then read them back through Langfuse's public API.
 *   3. Check: 2 "triage" traces, 4 generations, the failed attempts marked WARNING with the
 *      status code, token usage and cost on the successful ones.
 *
 * Needs LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { llmStats, renderStats } from "../llm.ts";
import { flushTracing, initTracing, langfuseConfigured, shutdownTracing } from "../telemetry.ts";
import { resetClaudeClient, triage, type FailureReport } from "../triage.ts";
import { startMockAnthropic } from "./mock-anthropic.ts";

assert.ok(langfuseConfigured(), "set LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL");
const base = process.env.LANGFUSE_BASE_URL ?? "http://localhost:3000";
const auth = "Basic " + Buffer.from(`${process.env.LANGFUSE_PUBLIC_KEY}:${process.env.LANGFUSE_SECRET_KEY}`).toString("base64");
const runId = `e2e-${Date.now()}`;
const startedAt = new Date(Date.now() - 5_000).toISOString();

const mock = await startMockAnthropic([
  { status: 429, headers: { "retry-after": "1" } },
  { usage: { input_tokens: 1500, output_tokens: 220 } },
  { status: 529 },
  { usage: { input_tokens: 1400, output_tokens: 190, cache_read_input_tokens: 1000 } },
]);
process.env.ANTHROPIC_BASE_URL = mock.url;
process.env.ANTHROPIC_API_KEY = "mock-key";
process.env.LLM_RETRY_BASE_MS = "200";
resetClaudeClient();
initTracing();

const failure = (n: number): FailureReport => ({
  title: `${runId} checkout > total includes tax (${n})`,
  project: "chromium",
  location: "tests/storefront.spec.ts:88",
  outcome: "unexpected",
  attempts: 1,
  errors: ["Error: expect(locator).toHaveText(expected) failed\n\nExpected: \"$32.39\"\nReceived: \"$29.99\""],
  steps: ["click Checkout", "FAILED expect toHaveText"],
});

const results = [await triage(failure(1)), await triage(failure(2))];
await flushTracing();
await shutdownTracing();
await mock.close();
assert.deepEqual(results.map((r) => r.source), ["claude", "claude"]);
console.log("triaged:", results.map((r) => `${r.category} (${r.note})`).join("; "));

async function get(path: string): Promise<any> {
  const res = await fetch(`${base}${path}`, { headers: { Authorization: auth } });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

// Ingestion is asynchronous (web -> queue -> worker -> ClickHouse): poll for up to 3 minutes.
// Langfuse v4 reads everything through the v2 observations API: a trace is its root observation.
let traces: any[] = [];
let generations: any[] = [];
const since = encodeURIComponent(startedAt);
const fields = "fields=core,basic,io,model,usage,metrics";
const deadline = Date.now() + 180_000;
while (Date.now() < deadline) {
  traces = (await get(`/api/public/v2/observations?isRootObservation=true&name=triage&fromStartTime=${since}&limit=50&${fields}`)).data;
  const ids = new Set(traces.map((t) => t.traceId));
  generations = (await get(`/api/public/v2/observations?type=GENERATION&fromStartTime=${since}&limit=100&${fields}`)).data
    .filter((o: any) => ids.has(o.traceId));
  if (traces.length === 2 && generations.length === 4 && generations.every((g) => g.endTime)) break;
  await new Promise((r) => setTimeout(r, 5_000));
}
console.log(`found ${traces.length} traces and ${generations.length} generations`);
if (generations.length !== 4) console.log(JSON.stringify({ traces, generations }, null, 2).slice(0, 4000));

assert.equal(traces.length, 2, "two triage traces");
for (const t of traces) assert.match(String(t.output), /product-bug/, "the verdict is the trace output");
assert.equal(generations.length, 4, "four generations (two attempts per failure)");
const byName = (attempt: number) => generations.filter((g) => g.name === `claude.triage (attempt ${attempt})`);
const failedAttempts = byName(1).filter((g) => g.level === "WARNING");
assert.equal(failedAttempts.length, 2, "both first attempts marked WARNING");
assert.ok(failedAttempts.some((g) => /^429 rate limited/.test(g.statusMessage)), "429 recorded");
assert.ok(failedAttempts.some((g) => /^529 overloaded/.test(g.statusMessage)), "529 recorded");
const ok = byName(2);
assert.equal(ok.length, 2);
for (const g of ok) {
  assert.equal(g.model, "claude-opus-5-5");
  assert.ok(g.usageDetails?.input >= 1400, `input tokens recorded: ${JSON.stringify(g.usageDetails)}`);
  assert.ok((g.costDetails?.total ?? 0) > 0, `cost recorded: ${JSON.stringify(g.costDetails)}`);
}
assert.ok(ok.some((g) => g.usageDetails?.cache_read_input_tokens === 1000), "cache reads recorded");

const rows = generations
  .sort((a, b) => String(a.startTime).localeCompare(String(b.startTime)))
  .map((g) => `| ${g.name} | ${g.level} | ${g.statusMessage ?? ""} | ${g.usageDetails?.input ?? 0} | ${g.usageDetails?.output ?? 0} | ${g.costDetails?.total?.toFixed(5) ?? ""} | ${g.latency ?? ""} |`);
const summary = [
  "## Langfuse end-to-end check", "",
  `Self-hosted Langfuse received ${traces.length} triage traces with ${generations.length} generations, read back through its public API:`, "",
  "| Generation | Level | Status | Input tokens | Output tokens | Cost (USD) | Latency (s) |", "|---|---|---|---|---|---|---|",
  ...rows, "", renderStats(llmStats()),
].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
console.log("Langfuse end-to-end check passed");
