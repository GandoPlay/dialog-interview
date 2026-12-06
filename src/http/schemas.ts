import { z } from "zod";
import { AnalysisSchema } from "../analysis/schema";
import { analysisErrorKind, feedbackStatus, type FeedbackRow } from "../db/schema";

export const MAX_CONTENT_LENGTH = 5_000;

export const SubmitBody = z.object({
  content: z
    .string()
    .max(MAX_CONTENT_LENGTH, `content must be at most ${MAX_CONTENT_LENGTH} characters`)
    .refine((value) => value.trim().length > 0, "content must not be blank"),
});

export const IdParams = z.object({ id: z.uuid("id must be a UUID") });

export const ListQuery = z.object({
  status: z.enum(feedbackStatus.enumValues).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).optional(),
});

export const FeedbackItem = z.object({
  id: z.uuid(),
  content: z.string(),
  status: z.enum(feedbackStatus.enumValues),
  attempt_count: z.number().int(),
  analysis: AnalysisSchema.nullable(),
  error: z.object({ kind: z.enum(analysisErrorKind.enumValues), message: z.string() }).nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});

export const FeedbackDetail = FeedbackItem.extend({ raw_response: z.string().nullable() });

export const FeedbackPage = z.object({
  items: z.array(FeedbackItem),
  next_cursor: z.string().nullable(),
});

export const ErrorBody = z.object({
  error: z.object({
    code: z.enum(["VALIDATION_ERROR", "NOT_FOUND", "INVALID_STATE", "INTERNAL"]),
    message: z.string(),
  }),
});

export type ErrorCode = z.infer<typeof ErrorBody>["error"]["code"];

export function toItem(row: FeedbackRow): z.infer<typeof FeedbackItem> {
  return {
    id: row.id,
    content: row.content,
    status: row.status,
    attempt_count: row.attemptCount,
    analysis: row.status === "DONE" ? row.analysis : null,
    error:
      row.status === "FAILED" && row.errorKind
        ? { kind: row.errorKind, message: row.errorMessage ?? "" }
        : null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export function toDetail(row: FeedbackRow): z.infer<typeof FeedbackDetail> {
  return { ...toItem(row), raw_response: row.rawResponse };
}

export function errorBody(code: ErrorCode, message: string): z.infer<typeof ErrorBody> {
  return { error: { code, message } };
}
