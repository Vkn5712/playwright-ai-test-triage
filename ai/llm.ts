import Anthropic from "@anthropic-ai/sdk";
import { startObservation } from "@langfuse/tracing";

/**
 * Calls to Claude with the things an on-call engineer needs when the AI part misbehaves:
 * every attempt is a Langfuse generation (model, tokens, latency, request id, error), 429 and
 * overload errors are retried with backoff that honours retry-after, and a per-run budget caps
 * how many calls and tokens one CI run can spend.
 *
 * The SDK client is created with maxRetries: 0 so these retries are visible here, attempt by
 * attempt, instead of happening silently inside the SDK.
 */

export type CallOutcome = "ok" | "refusal" | "failed" | "skipped";

export type CallRecord = {
  name: string;
  model: string;
  outcome: CallOutcome;
  attempts: number;
  /** Wall time including retries and waits: what the caller actually waited. */
  latencyMs: number;
  attemptLatenciesMs: number[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  rateLimited: number;
  retryReasons: string[];
  requestIds: string[];
  error?: string;
};

export type Limits = {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Longest retry-after the caller will wait; longer means the quota is gone for now: give up. */
  maxRetryAfterMs: number;
  maxCalls: number;
  tokenBudget: number;
  p95TargetMs: number;
};

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export function limitsFromEnv(): Limits {
  return {
    maxAttempts: num("LLM_MAX_ATTEMPTS", 4),
    baseDelayMs: num("LLM_RETRY_BASE_MS", 1_000),
    maxDelayMs: num("LLM_RETRY_MAX_MS", 20_000),
    maxRetryAfterMs: num("LLM_MAX_RETRY_AFTER_MS", 60_000),
    maxCalls: num("LLM_MAX_CALLS", 20),
    tokenBudget: num("LLM_TOKEN_BUDGET", 300_000),
    // Whole calls, not time to first token: a structured answer from Claude takes seconds, so
    // the default target is 30 s. Set LLM_P95_TARGET_MS to tighten it.
    p95TargetMs: num("LLM_P95_TARGET_MS", 30_000),
  };
}

let limits = limitsFromEnv();
const records: CallRecord[] = [];

/** For tests. */
export function resetLlmState(next: Partial<Limits> = {}): void {
  records.length = 0;
  limits = { ...limitsFromEnv(), ...next };
}

export function callRecords(): readonly CallRecord[] {
  return records;
}

type Usage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};
type Message = { model: string; stop_reason: string | null; usage: Usage };
/**
 * What `send` may return: an SDK APIPromise (create) or a plain promise. `beta.messages.parse`
 * is typed as an APIPromise but returns a plain promise at runtime (SDK 1.20), so both work;
 * the request id then comes from the `_request_id` the SDK puts on every message.
 */
type Sendable<T> = PromiseLike<T> & { withResponse?: () => Promise<{ data: T; request_id: string | null | undefined }> };

async function receive<T>(pending: Sendable<T>): Promise<{ data: T; request_id: string | null | undefined }> {
  if (typeof pending.withResponse === "function") return pending.withResponse();
  const data = await pending;
  return { data, request_id: (data as { _request_id?: string | null })._request_id };
}
type Parent = { startObservation: typeof startObservation };

/** USD per million tokens, from Anthropic's price list (November 2026). Only for the cost column in Langfuse. */
const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
};

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

export type CallOptions<T> = {
  name: string;
  model: string;
  /** What to show as the generation's input in Langfuse (keep screenshots and secrets out). */
  input: unknown;
  modelParameters?: Record<string, string | number>;
  parent?: Parent;
  send: () => Sendable<T>;
  summarize?: (message: T) => unknown;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Sends one request, retrying what is worth retrying. Returns the message, or null when the
 * call was skipped (budget) or every attempt failed; `record` says which and why.
 * Errors that a retry cannot fix (bad request, bad credentials) are thrown after being recorded.
 */
export async function tracedCall<T extends Message>(opts: CallOptions<T>): Promise<{ message: T | null; record: CallRecord }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const record: CallRecord = {
    name: opts.name, model: opts.model, outcome: "skipped", attempts: 0, latencyMs: 0, attemptLatenciesMs: [],
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, rateLimited: 0, retryReasons: [], requestIds: [],
  };
  records.push(record);

  const made = records.filter((r) => r.outcome !== "skipped" && r !== record).length;
  const used = tokensUsed();
  if (made >= limits.maxCalls) {
    record.error = `call limit reached (${limits.maxCalls} per run, LLM_MAX_CALLS)`;
    return { message: null, record };
  }
  if (used >= limits.tokenBudget) {
    record.error = `token budget used up (${used} of ${limits.tokenBudget} per run, LLM_TOKEN_BUDGET)`;
    return { message: null, record };
  }

  const start = performance.now();
  const begin = opts.parent ? opts.parent.startObservation.bind(opts.parent) : startObservation;
  for (let attempt = 1; ; attempt++) {
    record.attempts = attempt;
    const generation = begin(`${opts.name} (attempt ${attempt})`, {
      model: opts.model,
      input: opts.input,
      modelParameters: opts.modelParameters,
      metadata: { attempt },
    }, { asType: "generation" });
    const attemptStart = performance.now();
    try {
      const { data, request_id } = await receive(opts.send());
      record.attemptLatenciesMs.push(Math.round(performance.now() - attemptStart));
      record.latencyMs = Math.round(performance.now() - start);
      if (request_id) record.requestIds.push(request_id);
      const u = data.usage;
      record.model = data.model;
      record.inputTokens += u.input_tokens;
      record.outputTokens += u.output_tokens;
      record.cacheReadTokens += u.cache_read_input_tokens ?? 0;
      record.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
      record.outcome = data.stop_reason === "refusal" ? "refusal" : "ok";
      generation.update({
        model: data.model,
        output: opts.summarize ? opts.summarize(data) : undefined,
        usageDetails: {
          input: u.input_tokens,
          output: u.output_tokens,
          cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
          cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
        },
        costDetails: cost(data.model, u),
        metadata: { request_id, stop_reason: data.stop_reason },
        ...(record.outcome === "refusal" ? { level: "WARNING" as const, statusMessage: "Claude declined (stop_reason: refusal)" } : {}),
      }).end();
      return { message: data, record };
    } catch (error) {
      record.attemptLatenciesMs.push(Math.round(performance.now() - attemptStart));
      record.latencyMs = Math.round(performance.now() - start);
      const { retryable, reason, retryAfterMs, requestId } = classify(error);
      if (requestId) record.requestIds.push(requestId);
      if (reason.startsWith("429")) record.rateLimited++;
      const last = !retryable || attempt >= limits.maxAttempts || (retryAfterMs ?? 0) > limits.maxRetryAfterMs;
      generation.update({
        level: last ? "ERROR" : "WARNING",
        statusMessage: reason,
        metadata: { request_id: requestId, retry_after_ms: retryAfterMs, will_retry: !last },
      }).end();
      if (!retryable) {
        record.outcome = "failed";
        record.error = reason;
        throw error;
      }
      if (last) {
        record.outcome = "failed";
        record.error = (retryAfterMs ?? 0) > limits.maxRetryAfterMs
          ? `${reason}; retry-after ${Math.round(retryAfterMs! / 1000)}s is longer than this run will wait`
          : `${reason} (gave up after ${attempt} attempts)`;
        return { message: null, record };
      }
      record.retryReasons.push(reason);
      // Exponential backoff with jitter, unless the API said exactly how long to wait.
      const backoff = Math.min(limits.maxDelayMs, limits.baseDelayMs * 2 ** (attempt - 1));
      await sleep(retryAfterMs ?? Math.round(backoff / 2 + Math.random() * (backoff / 2)));
    }
  }
}

function classify(error: unknown): { retryable: boolean; reason: string; retryAfterMs?: number; requestId?: string } {
  if (error instanceof Anthropic.APIConnectionError) {
    return { retryable: true, reason: error instanceof Anthropic.APIConnectionTimeoutError ? "timeout" : `connection error: ${error.message}` };
  }
  if (error instanceof Anthropic.APIError) {
    const status = error.status ?? 0;
    const headers = error.headers;
    let retryAfterMs: number | undefined;
    const ms = Number(headers?.get("retry-after-ms"));
    const s = Number(headers?.get("retry-after"));
    if (Number.isFinite(ms) && ms > 0) retryAfterMs = ms;
    else if (Number.isFinite(s) && s > 0) retryAfterMs = s * 1000;
    const kind = status === 429 ? "rate limited" : status === 529 ? "overloaded" : status >= 500 ? "server error" : "request error";
    return {
      retryable: RETRYABLE_STATUS.has(status),
      reason: `${status} ${kind}: ${error.message.split("\n")[0].slice(0, 160)}`,
      retryAfterMs,
      requestId: error.requestID ?? undefined,
    };
  }
  return { retryable: false, reason: (error as Error)?.message ?? String(error) };
}

function cost(model: string, u: Usage): Record<string, number> | undefined {
  const p = PRICES[model];
  if (!p) return undefined;
  const parts = {
    input: (u.input_tokens * p.input) / 1e6,
    output: (u.output_tokens * p.output) / 1e6,
    cache_read_input_tokens: ((u.cache_read_input_tokens ?? 0) * p.cacheRead) / 1e6,
    cache_creation_input_tokens: ((u.cache_creation_input_tokens ?? 0) * p.cacheWrite) / 1e6,
  };
  return { ...parts, total: Object.values(parts).reduce((a, b) => a + b, 0) };
}

export function tokensUsed(): number {
  return records.reduce((sum, r) => sum + r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens, 0);
}

/** Nearest-rank percentile. */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

export type LlmStats = ReturnType<typeof llmStats>;

export function llmStats() {
  const made = records.filter((r) => r.outcome !== "skipped");
  const latencies = made.map((r) => r.latencyMs).sort((a, b) => a - b);
  const p95 = percentile(latencies, 95);
  return {
    calls: made.length,
    ok: records.filter((r) => r.outcome === "ok").length,
    refusals: records.filter((r) => r.outcome === "refusal").length,
    failed: records.filter((r) => r.outcome === "failed").length,
    skipped: records.filter((r) => r.outcome === "skipped").length,
    attempts: made.reduce((s, r) => s + r.attempts, 0),
    retries: made.reduce((s, r) => s + r.retryReasons.length, 0),
    rateLimited: made.reduce((s, r) => s + r.rateLimited, 0),
    latencyMs: { p50: percentile(latencies, 50), p95, max: latencies.at(-1) ?? 0 },
    tokens: {
      input: records.reduce((s, r) => s + r.inputTokens, 0),
      output: records.reduce((s, r) => s + r.outputTokens, 0),
      cacheRead: records.reduce((s, r) => s + r.cacheReadTokens, 0),
      cacheWrite: records.reduce((s, r) => s + r.cacheWriteTokens, 0),
      budget: limits.tokenBudget,
      used: tokensUsed(),
    },
    p95TargetMs: limits.p95TargetMs,
    p95Met: made.length === 0 || p95 <= limits.p95TargetMs,
    problems: records.filter((r) => r.error).map((r) => `${r.name}: ${r.error}`),
  };
}

export function renderStats(s: LlmStats): string {
  if (s.calls + s.skipped === 0) return "";
  const lines = [
    "## Claude API usage", "",
    "| Calls | OK | Refused | Failed | Skipped (budget) | Retries | 429s | p50 | p95 | Max | Input tokens | Output tokens | Cache read |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    `| ${s.calls} | ${s.ok} | ${s.refusals} | ${s.failed} | ${s.skipped} | ${s.retries} | ${s.rateLimited} | ${sec(s.latencyMs.p50)} | ${sec(s.latencyMs.p95)} | ${sec(s.latencyMs.max)} | ${s.tokens.input} | ${s.tokens.output} | ${s.tokens.cacheRead} |`,
    "",
    s.p95Met
      ? `p95 latency ${sec(s.latencyMs.p95)} is within the ${sec(s.p95TargetMs)} target.`
      : `**p95 latency ${sec(s.latencyMs.p95)} is over the ${sec(s.p95TargetMs)} target (LLM_P95_TARGET_MS).**`,
    `Token budget: ${s.tokens.used} of ${s.tokens.budget} used.`,
  ];
  if (s.problems.length) lines.push("", "Problems:", ...s.problems.map((p) => `- ${p}`));
  return lines.join("\n") + "\n";
}

const sec = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
