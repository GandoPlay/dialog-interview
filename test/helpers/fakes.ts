import type { AnalysisOutcome, Analyzer } from "../../src/analysis/analyzer";
import type { Analysis } from "../../src/analysis/schema";
import type { Logger } from "../../src/worker/worker";

export const sampleAnalysis: Analysis = {
  sentiment: "neutral",
  feature_requests: [{ title: "Dark mode", confidence: 0.95 }],
  actionable_insight: "Build a dark mode theme.",
};

export function succeeded(analysis: Analysis = sampleAnalysis): AnalysisOutcome {
  return { ok: true, analysis, raw: JSON.stringify(analysis), usage: { inputTokens: 600, outputTokens: 80 } };
}

type Handler = (content: string, signal: AbortSignal) => AnalysisOutcome | Promise<AnalysisOutcome>;

export function scriptedAnalyzer(handler: Handler): Analyzer & { calls: string[] } {
  const calls: string[] = [];
  return {
    model: "fake/model",
    calls,
    async analyze(content, { signal }) {
      calls.push(content);
      return handler(content, signal);
    },
  };
}

export function untilAborted(signal: AbortSignal): Promise<AnalysisOutcome> {
  return new Promise((resolve) => {
    const timeout = () => resolve({ ok: false, kind: "timeout", message: "aborted", raw: null });
    if (signal.aborted) return timeout();
    signal.addEventListener("abort", timeout, { once: true });
  });
}

export interface LogEntry {
  level: "info" | "warn" | "error";
  obj: Record<string, unknown>;
  msg: string;
}

export function capturingLogger(): Logger & { entries: LogEntry[]; events(name: string): LogEntry[] } {
  const entries: LogEntry[] = [];
  const record = (level: LogEntry["level"]) => (obj: object, msg: string) => {
    entries.push({ level, obj: obj as Record<string, unknown>, msg });
  };
  return {
    entries,
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    events: (name) => entries.filter((entry) => entry.obj.event === name),
  };
}

export async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
