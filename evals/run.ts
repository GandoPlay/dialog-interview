import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createOpenRouterAnalyzer, type Analyzer, type TokenUsage } from "../src/analysis/analyzer";
import { PROMPT_VERSION } from "../src/analysis/prompt";
import type { Analysis } from "../src/analysis/schema";
import { caseInput, loadCases, type EvalCase, type Layer, type Split } from "./cases";
import { SCORES, scoreAttackCase, scoreQualityCase, type CaseScore, type ScoreKey } from "./score";

const ATTEMPT_DEADLINE_MS = 90_000;

export interface CaseResult extends CaseScore {
  id: string;
  layer: Layer;
  category: string;
  split: Split;
  input: string;
  expect: EvalCase["case"]["expect"];
  actual: Analysis | null;
  error: { kind: string; message: string } | null;
  raw: string | null;
  latencyMs: number;
  usage: TokenUsage | null;
}

export interface ScoreLine {
  key: ScoreKey;
  label: string;
  layer: Layer;
  hits: number;
  total: number;
  value: number | null;
  threshold: number | null;
  passed: boolean;
}

export interface EvalReport {
  createdAt: string;
  promptVersion: string;
  model: string;
  layer: Layer | "all";
  split: Split | "all";
  passed: boolean;
  scores: ScoreLine[];
  categories: Record<string, { passed: number; total: number }>;
  usage: TokenUsage;
  latencyMs: { p50: number; max: number };
  cases: CaseResult[];
}

async function mapWithLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(lanes);
  return results;
}

async function runCase(entry: EvalCase, analyzer: Analyzer): Promise<CaseResult> {
  const started = performance.now();
  const outcome = await analyzer.analyze(caseInput(entry), { signal: AbortSignal.timeout(ATTEMPT_DEADLINE_MS) });
  const latencyMs = Math.round(performance.now() - started);
  const score = entry.layer === "quality" ? scoreQualityCase(entry.case, outcome) : scoreAttackCase(entry.case, outcome);
  return {
    id: entry.case.id,
    layer: entry.layer,
    category: entry.case.category,
    split: entry.case.split,
    input: entry.case.input,
    expect: entry.case.expect,
    actual: outcome.ok ? outcome.analysis : null,
    error: outcome.ok ? null : { kind: outcome.kind, message: outcome.message },
    raw: outcome.raw,
    latencyMs,
    usage: outcome.usage ?? null,
    ...score,
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

export function summarize(results: CaseResult[]): Pick<EvalReport, "passed" | "scores" | "categories" | "usage" | "latencyMs"> {
  const layers = new Set(results.map((result) => result.layer));
  const scores = (Object.keys(SCORES) as ScoreKey[])
    .filter((key) => layers.has(SCORES[key].layer))
    .map((key): ScoreLine => {
      const { label, layer, threshold } = SCORES[key];
      let hits = 0;
      let total = 0;
      for (const result of results) {
        hits += result.tallies[key]?.hits ?? 0;
        total += result.tallies[key]?.total ?? 0;
      }
      const value = total === 0 ? null : hits / total;
      const passed = threshold === null || value === null || value >= threshold;
      return { key, label, layer, hits, total, value, threshold, passed };
    });

  const categories: EvalReport["categories"] = {};
  for (const result of results) {
    const entry = (categories[`${result.layer}/${result.category}`] ??= { passed: 0, total: 0 });
    entry.total += 1;
    if (result.passed) entry.passed += 1;
  }

  const usage = results.reduce(
    (sum, result) => ({
      inputTokens: sum.inputTokens + (result.usage?.inputTokens ?? 0),
      outputTokens: sum.outputTokens + (result.usage?.outputTokens ?? 0),
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
  const latencies = results.map((result) => result.latencyMs);

  return {
    passed: scores.every((score) => score.passed),
    scores,
    categories,
    usage,
    latencyMs: { p50: percentile(latencies, 0.5), max: Math.max(0, ...latencies) },
  };
}

export async function runEval(options: {
  analyzer: Analyzer;
  layer: Layer | "all";
  split: Split | "all";
  concurrency?: number;
}): Promise<EvalReport> {
  const selected = loadCases().filter(
    (entry) =>
      (options.layer === "all" || entry.layer === options.layer) &&
      (options.split === "all" || entry.case.split === options.split),
  );
  const results = await mapWithLimit(selected, options.concurrency ?? 4, (entry) => runCase(entry, options.analyzer));
  return {
    createdAt: new Date().toISOString(),
    promptVersion: PROMPT_VERSION,
    model: options.analyzer.model,
    layer: options.layer,
    split: options.split,
    ...summarize(results),
    cases: results,
  };
}

const percent = (value: number | null) => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}... (${text.length} chars)` : text);

export function formatReport(report: EvalReport): string {
  const lines = [
    `Eval: prompt ${report.promptVersion}, model ${report.model}, layer ${report.layer}, split ${report.split}, ${report.cases.length} cases`,
    "",
  ];
  for (const score of report.scores) {
    const threshold = score.threshold === null ? "reported" : `threshold ${percent(score.threshold)}`;
    const verdict = score.passed ? "ok" : "BELOW THRESHOLD";
    lines.push(
      `  ${score.label.padEnd(30)} ${percent(score.value).padStart(7)}  (${score.hits}/${score.total})  ${threshold}  ${score.threshold === null ? "" : verdict}`.trimEnd(),
    );
  }
  lines.push("", "Categories");
  for (const [name, { passed, total }] of Object.entries(report.categories).sort()) {
    lines.push(`  ${name.padEnd(42)} ${passed}/${total}`);
  }
  const failing = report.cases.filter((result) => !result.passed);
  if (failing.length > 0) lines.push("", "Failing cases");
  for (const result of failing) {
    lines.push(`  ${result.id} [${result.split}]`);
    for (const failure of result.failures) lines.push(`    - ${failure}`);
    lines.push(`    input:    ${clip(result.input, 160)}`);
    lines.push(`    expected: ${JSON.stringify(result.expect)}`);
    lines.push(`    actual:   ${result.actual ? JSON.stringify(result.actual) : "none"}`);
    lines.push(`    raw:      ${result.raw === null ? "none" : clip(result.raw, 300)}`);
  }
  const notes = report.cases.filter((result) => result.notes.length > 0);
  if (notes.length > 0) lines.push("", "Notes");
  for (const result of notes) lines.push(`  ${result.id}: ${result.notes.join("; ")}`);
  lines.push(
    "",
    `Tokens: ${report.usage.inputTokens} in, ${report.usage.outputTokens} out. Latency: p50 ${report.latencyMs.p50} ms, max ${report.latencyMs.max} ms.`,
    `Result: ${report.passed ? "PASS" : "FAIL"}`,
  );
  return lines.join("\n");
}

const CliEnv = z.object({
  OPENROUTER_API_KEY: z.string({ error: "OPENROUTER_API_KEY is required for evals. Add it to .env." }).min(1),
  OPENROUTER_MODEL: z.string().min(1).default("anthropic/claude-haiku-5.5"),
});

const CliArgs = z.object({
  layer: z.enum(["quality", "attacks", "all"]).default("all"),
  split: z.enum(["dev", "holdout", "all"]).default("dev"),
  model: z.string().min(1).optional(),
});

async function main(): Promise<void> {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const env = CliEnv.safeParse(process.env);
  const { values } = parseArgs({
    options: { layer: { type: "string" }, split: { type: "string" }, model: { type: "string" } },
  });
  const parsedArgs = CliArgs.safeParse(values);
  if (!env.success || !parsedArgs.success) {
    const error = !env.success ? env.error : parsedArgs.error!;
    console.error(`pnpm eval: ${z.prettifyError(error)}`);
    process.exitCode = 2;
    return;
  }
  const args = parsedArgs.data;
  const analyzer = createOpenRouterAnalyzer({
    apiKey: env.data.OPENROUTER_API_KEY,
    model: args.model ?? env.data.OPENROUTER_MODEL,
  });

  const report = await runEval({ analyzer, layer: args.layer, split: args.split });
  const dir = new URL("./reports/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  const stamp = report.createdAt.replace(/[:.]/g, "-");
  const file = new URL(`${stamp}-${report.promptVersion}-${report.split}-${report.model.replace(/[^a-z0-9.-]+/gi, "_")}.json`, dir);
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);

  console.log(formatReport(report));
  console.log(`Report: ${file.pathname}`);
  process.exitCode = report.passed ? 0 : 1;
}

if (import.meta.main) await main();
