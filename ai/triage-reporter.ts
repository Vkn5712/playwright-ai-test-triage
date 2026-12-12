import fs from "node:fs";
import path from "node:path";
import type { FullResult, Reporter, Suite, TestCase, TestStep } from "@playwright/test/reporter";
import { llmStats, renderStats } from "./llm.ts";
import { flushTracing, initTracing, langfuseConfigured, shutdownTracing } from "./telemetry.ts";
import { triage, type FailureReport, type Triage } from "./triage.ts";

const OUT_DIR = "triage-report";
const MAX_FAILURES = Number(process.env.TRIAGE_MAX_FAILURES || 10);

/**
 * A Playwright reporter that triages every failed or flaky test once the run ends, and writes
 * triage-report/triage.md (also added to the GitHub Actions job summary).
 */
export default class TriageReporter implements Reporter {
  private root?: Suite;

  onBegin(_config: unknown, suite: Suite) {
    this.root = suite;
  }

  async onEnd(_result: FullResult) {
    const failed = (this.root?.allTests() ?? []).filter((t) => t.outcome() === "unexpected" || t.outcome() === "flaky");
    if (failed.length === 0) return;

    initTracing();
    const reports = failed.slice(0, MAX_FAILURES).map(toReport);
    const triaged: Array<{ report: FailureReport; triage: Triage }> = [];
    for (const report of reports) {
      triaged.push({ report, triage: await triage(report) });
    }
    // Spans are batched; without this flush the last traces never reach Langfuse.
    await flushTracing();
    await shutdownTracing();

    const stats = llmStats();
    const markdown = render(triaged, failed.length) + renderStats(stats);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, "triage.md"), markdown);
    fs.writeFileSync(path.join(OUT_DIR, "triage.json"), JSON.stringify(triaged, null, 2));
    fs.writeFileSync(path.join(OUT_DIR, "llm-stats.json"), JSON.stringify(stats, null, 2));
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);

    console.log(`\nTriage of ${triaged.length} failure(s) written to ${OUT_DIR}/triage.md`);
    if (stats.calls + stats.skipped > 0) {
      console.log(`  Claude: ${stats.calls} call(s), ${stats.retries} retr(ies), p95 ${stats.latencyMs.p95} ms, ${stats.tokens.used} tokens` +
        (langfuseConfigured() ? "; traces sent to Langfuse" : ""));
    }
    for (const { report, triage: t } of triaged) {
      console.log(`  [${t.category}, ${t.confidence}, ${t.source}] ${report.project} > ${report.title}: ${t.summary}`);
    }
  }

  printsToStdio() {
    return false;
  }
}

function toReport(test: TestCase): FailureReport {
  const failedResult = test.results.find((r) => r.status !== "passed" && r.status !== "skipped") ?? test.results.at(-1)!;
  const diagnostics = failedResult.attachments.find((a) => a.name === "diagnostics" && a.body);
  const screenshot = failedResult.attachments.find((a) => a.contentType === "image/png" && a.path);

  return {
    title: test.titlePath().slice(3).join(" > "),
    project: test.parent.project()?.name ?? "",
    location: `${path.relative(process.cwd(), test.location.file).replaceAll("\\", "/")}:${test.location.line}`,
    outcome: test.outcome() === "flaky" ? "flaky" : "unexpected",
    attempts: test.results.length,
    errors: failedResult.errors.map((e) => stripAnsi(e.message ?? e.value ?? "").slice(0, 3000)),
    steps: flattenSteps(failedResult.steps).slice(-15),
    diagnostics: diagnostics?.body ? JSON.parse(diagnostics.body.toString()) : undefined,
    screenshotPath: screenshot?.path,
  };
}

function flattenSteps(steps: TestStep[], depth = 0): string[] {
  return steps
    .filter((s) => s.category === "test.step" || s.category === "pw:api" || s.category === "expect")
    .flatMap((s) => [`${"  ".repeat(depth)}${s.error ? "FAILED " : ""}${s.title}`, ...flattenSteps(s.steps, depth + 1)]);
}

function render(items: Array<{ report: FailureReport; triage: Triage }>, totalFailed: number): string {
  const lines = [`## Failure triage (${items.length} of ${totalFailed})`, ""];
  lines.push("| Test | Verdict | Confidence | Summary |", "|---|---|---|---|");
  for (const { report, triage: t } of items) {
    lines.push(`| ${esc(report.project)} › ${esc(report.title)} | ${t.category} | ${t.confidence} | ${esc(t.summary)} |`);
  }
  lines.push("");
  for (const { report, triage: t } of items) {
    lines.push(`### ${report.project} › ${report.title}`, "");
    lines.push(`- **Where:** \`${report.location}\` (${report.outcome}, ${report.attempts} attempt(s))`);
    lines.push(`- **Verdict:** ${t.category}, ${t.confidence} confidence, by ${t.source === "claude" ? "Claude" : "rules"}${t.note ? ` (${t.note})` : ""}`);
    lines.push(`- **Summary:** ${t.summary}`);
    lines.push(`- **Next step:** ${t.nextStep}`);
    if (t.evidence.length) lines.push("- **Evidence:**", ...t.evidence.map((e) => `  - ${e}`));
    lines.push("");
  }
  lines.push("_AI verdicts are a first read for a tester to confirm, not a final answer._", "");
  return lines.join("\n");
}

function esc(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}
