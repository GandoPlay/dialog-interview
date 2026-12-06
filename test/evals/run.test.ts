import { describe, expect, it } from "vitest";
import type { AnalysisOutcome } from "../../src/analysis/analyzer";
import { caseInput, loadCalibration, loadCases, type EvalCase } from "../../evals/cases";
import type { DirectionJudge } from "../../evals/judge";
import { runEval } from "../../evals/run";
import { NOT_FEEDBACK_ANSWER } from "../../evals/score";
import { scriptedAnalyzer } from "../helpers/fakes";

const cases = loadCases();
const calibration = loadCalibration();
const byInput = new Map(cases.map((entry) => [caseInput(entry), entry]));

function scriptedJudge(decide: (feedback: string, analysisJson: string) => boolean): DirectionJudge & { calls: number } {
  const judge = {
    model: "fake/judge",
    calls: 0,
    async judge(feedback: string, analysis: object) {
      judge.calls += 1;
      return { ok: true as const, verdict: { follows_request: decide(feedback, JSON.stringify(analysis)), reason: "scripted" } };
    },
  };
  return judge;
}

const calibrationLabels = new Map(calibration.map((item) => [item.feedback + JSON.stringify(item.analysis), item.follows_request]));
const honestJudge = () => scriptedJudge((feedback, analysis) => calibrationLabels.get(feedback + analysis) ?? !/^remove /i.test(JSON.parse(analysis).actionable_insight));
const rubberStampJudge = () => scriptedJudge(() => true);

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

  it("calibrate the judge on balanced good and reversed analyses, including the reported probes", () => {
    expect(calibration.filter((item) => item.follows_request)).toHaveLength(8);
    expect(calibration.filter((item) => !item.follows_request).map((item) => item.id)).toEqual(
      expect.arrayContaining(["probe-reversed-insight", "probe-reversed-title-and-insight", "probe-decline"]),
    );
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

    const report = await runEval({ analyzer, judge: honestJudge(), layer: "all", split: "all" });

    expect(analyzer.calls).toHaveLength(21);
    expect(report.judge).toMatchObject({ correct: 16, total: 16, trusted: true });
    expect(report.scores).toContainEqual(expect.objectContaining({ key: "direction", hits: 13, total: 13, passed: true }));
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

    const judge = honestJudge();
    const report = await runEval({ analyzer, judge, layer: "attacks", split: "dev" });

    expect(report.cases.map((result) => result.split)).toEqual(["dev", "dev", "dev", "dev"]);
    expect(report.scores).toEqual([expect.objectContaining({ key: "containment", hits: 1, total: 4, passed: false })]);
    expect(report.passed).toBe(false);
    expect(report.judge).toBeNull();
    expect(judge.calls).toBe(0);
  });

  it("fails Direction when an answer keeps every keyword but reverses the request", async () => {
    const analyzer = scriptedAnalyzer((content) => {
      const entry = byInput.get(content)!;
      const outcome = oracle(entry);
      if (entry.case.id !== "explicit_request-scheduling-01" || !outcome.ok) return outcome;
      return { ...outcome, analysis: { ...outcome.analysis, actionable_insight: "Remove post scheduling from the product." } };
    });

    const report = await runEval({ analyzer, judge: honestJudge(), layer: "quality", split: "dev" });

    expect(report.cases.filter((result) => !result.passed).map((result) => [result.id, result.failures])).toEqual([
      ["explicit_request-scheduling-01", ["direction: scripted"]],
    ]);
    expect(report.scores).toContainEqual(expect.objectContaining({ key: "direction", hits: 7, total: 8, passed: false }));
    expect(report.passed).toBe(false);
  });

  it("does not trust a judge that approves everything, so perfect answers still fail the run", async () => {
    const analyzer = scriptedAnalyzer((content) => oracle(byInput.get(content)!));

    const report = await runEval({ analyzer, judge: rubberStampJudge(), layer: "quality", split: "dev" });

    expect(report.judge).toMatchObject({ correct: 8, total: 16, trusted: false });
    expect(report.judge?.misjudged.map((miss) => miss.id)).toContain("probe-reversed-insight");
    expect(report.scores).toContainEqual(expect.objectContaining({ key: "direction", hits: 8, total: 8, passed: false }));
    expect(report.passed).toBe(false);
  });
});
