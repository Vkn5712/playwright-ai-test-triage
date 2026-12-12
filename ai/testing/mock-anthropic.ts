import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for the Anthropic Messages API, for tests and the Langfuse end-to-end check. It
 * plays a script of responses (429 with retry-after, 529, slow answers...) so retries, budgets
 * and tracing can be tested without an API key and without spending anything. It does not
 * pretend to be Claude: the "answers" are fixed JSON.
 */
export type MockStep = {
  status?: number;
  delayMs?: number;
  headers?: Record<string, string>;
  /** Text of the reply (for 200). Defaults to a valid triage verdict. */
  text?: string;
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  stopReason?: string;
};

export const VERDICT = JSON.stringify({
  category: "product-bug",
  confidence: "high",
  summary: "The cart page threw an uncaught TypeError when the item was removed.",
  evidence: ["Uncaught: TypeError: Cannot read properties of undefined (reading 'id')"],
  nextStep: "Reproduce with the console open and file a bug with the stack trace.",
});

export type MockServer = { url: string; requests: Array<{ path: string; body: any; at: number }>; close(): Promise<void> };

/** Plays `script` in order, then `then` for every request after that. */
export async function startMockAnthropic(script: MockStep[] = [], then: MockStep = {}): Promise<MockServer> {
  const steps = [...script];
  const requests: MockServer["requests"] = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const step = steps.shift() ?? then;
      requests.push({ path: req.url ?? "", body: raw ? JSON.parse(raw) : null, at: Date.now() });
      if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
      const status = step.status ?? 200;
      const requestId = `req_mock_${++n}`;
      const headers = { "content-type": "application/json", "request-id": requestId, ...step.headers };
      if (status !== 200) {
        const type = status === 429 ? "rate_limit_error" : status === 529 ? "overloaded_error" : status >= 500 ? "api_error" : "invalid_request_error";
        res.writeHead(status, headers).end(JSON.stringify({ type: "error", error: { type, message: `mock ${type}` }, request_id: requestId }));
        return;
      }
      res.writeHead(200, headers).end(JSON.stringify({
        id: `msg_mock_${n}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: step.text ?? VERDICT }],
        stop_reason: step.stopReason ?? "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1200, output_tokens: 180, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...step.usage },
      }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
