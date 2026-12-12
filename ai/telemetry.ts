import { LangfuseSpanProcessor } from "@langfuse/otel";
import { setLangfuseTracerProvider } from "@langfuse/tracing";
import type { SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

let provider: NodeTracerProvider | undefined;

export function langfuseConfigured(): boolean {
  return Boolean(process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY);
}

/**
 * Starts tracing once per process. With LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY set (and
 * LANGFUSE_BASE_URL for a self-hosted instance), spans go to Langfuse. Tests pass their own
 * processor to capture spans in memory. With neither, every observation is a no-op.
 */
export function initTracing(extraProcessors: SpanProcessor[] = []): boolean {
  if (provider) return true;
  const spanProcessors = [...extraProcessors];
  if (langfuseConfigured()) {
    spanProcessors.push(new LangfuseSpanProcessor({
      environment: process.env.LANGFUSE_TRACING_ENVIRONMENT ?? (process.env.CI ? "ci" : "local"),
      release: process.env.GITHUB_SHA?.slice(0, 7),
    }));
  }
  if (spanProcessors.length === 0) return false;
  provider = new NodeTracerProvider({ spanProcessors });
  setLangfuseTracerProvider(provider);
  return true;
}

/** Sends buffered spans. The reporter calls it before the process exits, or traces are lost. */
export async function flushTracing(): Promise<void> {
  await provider?.forceFlush();
}

export async function shutdownTracing(): Promise<void> {
  await provider?.shutdown();
  provider = undefined;
  setLangfuseTracerProvider(null);
}
