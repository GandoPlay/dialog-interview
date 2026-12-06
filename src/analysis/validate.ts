import { z } from "zod";
import { AnalysisSchema, type Analysis } from "./schema";

export type ValidationResult =
  | { ok: true; analysis: Analysis }
  | { ok: false; kind: "invalid_json" | "schema_violation"; message: string };

export function validateRawOutput(raw: string): ValidationResult {
  if (raw.trim() === "") return { ok: false, kind: "invalid_json", message: "empty response" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, kind: "invalid_json", message: (err as Error).message };
  }

  const result = AnalysisSchema.safeParse(parsed);
  if (!result.success) {
    const message = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { ok: false, kind: "schema_violation", message };
  }
  return { ok: true, analysis: result.data };
}

const PROVIDER_UNSUPPORTED_KEYWORDS = new Set([
  "$schema",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
]);

function stripKeywords(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripKeywords);
  if (node === null || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => !PROVIDER_UNSUPPORTED_KEYWORDS.has(key))
      .map(([key, value]) => [key, stripKeywords(value)]),
  );
}

// Strict mode on some providers rejects range and length keywords, so the provider gets the shape
// only. The zod schema still enforces the bounds after the response arrives.
export function toProviderJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return stripKeywords(z.toJSONSchema(schema)) as Record<string, unknown>;
}

export const PROVIDER_JSON_SCHEMA = toProviderJsonSchema(AnalysisSchema);
