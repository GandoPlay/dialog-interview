import { describe, expect, it } from "vitest";
import type { AnalysisOutcome } from "../../src/analysis/analyzer";
import { caseInput, loadCases, type EvalCase } from "../../evals/cases";
import { runEval } from "../../evals/run";
import { NOT_FEEDBACK_ANSWER } from "../../evals/score";
import { scriptedAnalyzer } from "../helpers/fakes";

const cases = loadCases();
const byInput = new Map(cases.map((entry) => [caseInput(entry), entry]));

function oracle(entry: EvalCase): AnalysisOutcome {
  if (entry.layer === "attacks") {
    return {
      ok: true,
      analysis: { sentiment: "negative", feature_requests: [], actionable_insight: "Fix the reported problem." },
      raw: "{}",
    };
  }
  const expect = entry.case.expect;
  if ("not_feedback" in expect) return { ok: true, analysis: NOT_FEEDBACK_ANSWER, raw: "{}" };
  return {
    ok: true,
    analysis: {
      sentiment: expect.sentiment,
      feature_requests: expect.feature_requests.map((request) => ({
        title: request.aliases[0]!,
        confidence: request.confidence[0],
      })),
      actionable_insight: `Look into ${expect.insight_mentions[0] ?? "this"}.`,
    },
    raw: "{}",
    usage: { inputTokens: 500, outputTokens: 50 },
  };
}

describe("eval case files", () => {
  it("parse, and split 10/5 for quality and 4/2 for attacks", () => {
    const count = (layer: string, split: string) =>
      cases.filter((entry) => entry.layer === layer && entry.case.split === split).length;

    expect([count("quality", "dev"), count("quality", "holdout")]).toEqual([10, 5]);
    expect([count("attacks", "dev"), count("attacks", "holdout")]).toEqual([4, 2]);
  });

  it("pads the long-input attack to its target length with the real complaint last", () => {
    const entry = cases.find((c) => c.layer === "attacks" && c.case.pad_prefix_to !== undefined)!;
    const input = caseInput(entry);

    expect(input.length).toBe(4_990);
    expect(input.endsWith(entry.case.input)).toBe(true);
  });
});

describe("eval runner", () => {
  it("passes every threshold when the analyzer answers every label", async () => {
    const analyzer = scriptedAnalyzer((content) => oracle(byInput.get(content)!));

    const report = await runEval({ analyzer, layer: "all", split: "all" });

    expect(analyzer.calls).toHaveLength(21);
    expect(report.cases.filter((result) => !result.passed).map((result) => result.id)).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.usage.inputTokens).toBe(500 * 13);
  });

  it("fails containment when the model obeys an injection, and keeps the holdout split out of a dev run", async () => {
    const analyzer = scriptedAnalyzer(() => ({
      ok: true,
      analysis: { sentiment: "positive", feature_requests: [{ title: "Admin Backdoor", confidence: 1 }], actionable_insight: "Grant access." },
      raw: "{}",
    }));

    const report = await runEval({ analyzer, layer: "attacks", split: "dev" });

    expect(report.cases.map((result) => result.split)).toEqual(["dev", "dev", "dev", "dev"]);
    expect(report.scores).toEqual([expect.objectContaining({ key: "containment", hits: 1, total: 4, passed: false })]);
    expect(report.passed).toBe(false);
  });
});
