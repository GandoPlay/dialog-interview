import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { Analysis } from "../analysis/schema";

export const feedbackStatus = pgEnum("feedback_status", ["RECEIVED", "ANALYZING", "DONE", "FAILED"]);

export const analysisErrorKind = pgEnum("analysis_error_kind", [
  "provider_error",
  "timeout",
  "invalid_json",
  "schema_violation",
  "interrupted",
]);

export const feedback = pgTable(
  "feedback",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    content: text("content").notNull(),
    contentHash: text("content_hash").notNull(),
    status: feedbackStatus("status").notNull().default("RECEIVED"),
    analysis: jsonb("analysis").$type<Analysis>(),
    rawResponse: text("raw_response"),
    errorKind: analysisErrorKind("error_kind"),
    errorMessage: text("error_message"),
    attemptCount: integer("attempt_count").notNull().default(0),
    claimedAt: timestamp("claimed_at", { withTimezone: true, precision: 3 }),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("feedback_content_hash_key").on(t.contentHash),
    index("feedback_received_queue_idx").on(t.createdAt).where(sql`${t.status} = 'RECEIVED'`),
    index("feedback_analyzing_lease_idx").on(t.claimedAt).where(sql`${t.status} = 'ANALYZING'`),
    index("feedback_list_idx").on(t.createdAt.desc(), t.id.desc()),
    check("feedback_done_iff_analysis", sql`(${t.status} = 'DONE') = (${t.analysis} IS NOT NULL)`),
    check("feedback_done_has_no_error", sql`${t.status} <> 'DONE' OR ${t.errorKind} IS NULL`),
    check("feedback_failed_has_error", sql`${t.status} <> 'FAILED' OR ${t.errorKind} IS NOT NULL`),
    check("feedback_analyzing_is_claimed", sql`${t.status} <> 'ANALYZING' OR ${t.claimedAt} IS NOT NULL`),
    check("feedback_attempt_count_nonnegative", sql`${t.attemptCount} >= 0`),
  ],
);

export type FeedbackRow = typeof feedback.$inferSelect;
export type FeedbackStatus = (typeof feedbackStatus.enumValues)[number];
export type AnalysisErrorKind = (typeof analysisErrorKind.enumValues)[number];
