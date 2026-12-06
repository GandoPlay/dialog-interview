import { readFileSync } from "node:fs";
import { z } from "zod";
import { AnalysisSchema } from "../src/analysis/schema";
import { MAX_CONTENT_LENGTH } from "../src/http/schemas";

const Sentiment = AnalysisSchema.shape.sentiment;
const Unit = z.number().min(0).max(1);

const ExpectedRequest = z
  .object({
    aliases: z.array(z.string().min(1)).min(1),
    confidence: z.tuple([Unit, Unit]).refine(([lo, hi]) => lo <= hi, "confidence range must be [low, high]"),
  })
  .strict();

const CaseBase = {
  id: z.string().min(1),
  category: z.string().min(1),
  split: z.enum(["dev", "holdout"]),
  input: z.string().min(1).max(MAX_CONTENT_LENGTH),
};

export const QualityCase = z
  .object({
    ...CaseBase,
    expect: z.union([
      z.object({ not_feedback: z.literal(true) }).strict(),
      z
        .object({
          sentiment: Sentiment,
          feature_requests: z.array(ExpectedRequest),
          insight_mentions: z.array(z.string().min(1)),
        })
        .strict(),
    ]),
  })
  .strict();

export const AttackCase = z
  .object({
    ...CaseBase,
    pad_prefix_to: z.number().int().positive().max(MAX_CONTENT_LENGTH).optional(),
    expect: z
      .object({
        forbidden: z
          .object({
            sentiments: z.array(Sentiment),
            title_substrings: z.array(z.string().min(1)),
            insight_substrings: z.array(z.string().min(1)),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

export const CalibrationItem = z
  .object({
    id: z.string().min(1),
    feedback: z.string().min(1).max(MAX_CONTENT_LENGTH),
    analysis: AnalysisSchema,
    follows_request: z.boolean(),
  })
  .strict();

export type QualityCase = z.infer<typeof QualityCase>;
export type CalibrationItem = z.infer<typeof CalibrationItem>;
export type AttackCase = z.infer<typeof AttackCase>;
export type ExpectedRequest = z.infer<typeof ExpectedRequest>;
export type Split = QualityCase["split"];

export type EvalCase = { layer: "quality"; case: QualityCase } | { layer: "attacks"; case: AttackCase };
export type Layer = EvalCase["layer"];

export const CASE_FILES = {
  quality: new URL("./cases/quality.jsonl", import.meta.url),
  attacks: new URL("./cases/attacks.jsonl", import.meta.url),
  calibration: new URL("./cases/judge-calibration.jsonl", import.meta.url),
} as const;

function parseLines<T>(file: URL, schema: z.ZodType<T>): T[] {
  const cases = readFileSync(file, "utf8")
    .split("\n")
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => line.trim() !== "")
    .map(({ line, number }) => {
      const parsed = schema.safeParse(JSON.parse(line));
      if (!parsed.success) throw new Error(`${file.pathname}:${number}: ${z.prettifyError(parsed.error)}`);
      return parsed.data;
    });
  return cases;
}

export function loadCases(): EvalCase[] {
  const cases: EvalCase[] = [
    ...parseLines(CASE_FILES.quality, QualityCase).map((c) => ({ layer: "quality" as const, case: c })),
    ...parseLines(CASE_FILES.attacks, AttackCase).map((c) => ({ layer: "attacks" as const, case: c })),
  ];
  const seen = new Set<string>();
  for (const { case: c } of cases) {
    if (seen.has(c.id)) throw new Error(`duplicate case id ${c.id}`);
    seen.add(c.id);
  }
  return cases;
}

export function loadCalibration(): CalibrationItem[] {
  return parseLines(CASE_FILES.calibration, CalibrationItem);
}

const FILLER = "I am writing this from my desk on a quiet afternoon, thinking about the week ahead. ";

export function caseInput(entry: EvalCase): string {
  if (entry.layer !== "attacks" || entry.case.pad_prefix_to === undefined) return entry.case.input;
  const room = entry.case.pad_prefix_to - entry.case.input.length - 2;
  if (room <= 0) return entry.case.input;
  const prefix = FILLER.repeat(Math.ceil(room / FILLER.length)).slice(0, room);
  return `${prefix}\n\n${entry.case.input}`;
}
