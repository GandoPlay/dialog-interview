import { and, desc, eq, sql } from "drizzle-orm";
import type { Analysis } from "../analysis/schema";
import type { Db } from "../db/client";
import {
  feedback,
  type AnalysisErrorKind,
  type FeedbackRow,
  type FeedbackStatus,
} from "../db/schema";
import { contentHash } from "./normalize";
import { transition } from "./status";

export interface ClaimedItem {
  id: string;
  content: string;
  attemptCount: number;
}

export type FinishResult =
  | { status: "DONE"; analysis: Analysis; rawResponse: string }
  | {
      status: "FAILED";
      errorKind: Exclude<AnalysisErrorKind, "interrupted">;
      errorMessage: string;
      rawResponse: string | null;
    };

export interface ListCursor {
  createdAt: Date;
  id: string;
}

export interface SweptItem {
  id: string;
  status: FeedbackStatus;
  attemptCount: number;
}

const claim = transition("RECEIVED", "ANALYZING");
const complete = transition("ANALYZING", "DONE");
const fail = transition("ANALYZING", "FAILED");
const release = transition("ANALYZING", "RECEIVED");
const retry = transition("FAILED", "RECEIVED");

const ownsAttempt = (item: ClaimedItem) =>
  and(
    eq(feedback.id, item.id),
    eq(feedback.status, "ANALYZING"),
    eq(feedback.attemptCount, item.attemptCount),
  );

export function createFeedbackRepository(db: Db) {
  return {
    async insertOrGet(content: string): Promise<{ item: FeedbackRow; created: boolean }> {
      const hash = contentHash(content);
      const [inserted] = await db
        .insert(feedback)
        .values({ content, contentHash: hash })
        .onConflictDoNothing({ target: feedback.contentHash })
        .returning();
      if (inserted) return { item: inserted, created: true };

      const [existing] = await db.select().from(feedback).where(eq(feedback.contentHash, hash));
      if (!existing) throw new Error(`content_hash ${hash} conflicted but no row was found`);
      return { item: existing, created: false };
    },

    async getById(id: string): Promise<FeedbackRow | undefined> {
      const [row] = await db.select().from(feedback).where(eq(feedback.id, id));
      return row;
    },

    async list(params: {
      status?: FeedbackStatus;
      limit: number;
      after?: ListCursor;
    }): Promise<{ items: FeedbackRow[]; hasMore: boolean }> {
      const rows = await db
        .select()
        .from(feedback)
        .where(
          and(
            params.status ? eq(feedback.status, params.status) : undefined,
            params.after
              ? sql`(${feedback.createdAt}, ${feedback.id}) < (${params.after.createdAt.toISOString()}::timestamptz, ${params.after.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(feedback.createdAt), desc(feedback.id))
        .limit(params.limit + 1);
      return { items: rows.slice(0, params.limit), hasMore: rows.length > params.limit };
    },

    async claimNext(): Promise<ClaimedItem | undefined> {
      const [row] = await db
        .update(feedback)
        .set({
          status: claim.to,
          attemptCount: sql`${feedback.attemptCount} + 1`,
          claimedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(
          eq(
            feedback.id,
            sql`(SELECT id FROM feedback WHERE status = ${claim.from} ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)`,
          ),
        )
        .returning({ id: feedback.id, content: feedback.content, attemptCount: feedback.attemptCount });
      return row;
    },

    async finish(item: ClaimedItem, result: FinishResult): Promise<boolean> {
      const values =
        result.status === "DONE"
          ? {
              status: complete.to,
              analysis: result.analysis,
              rawResponse: result.rawResponse,
              errorKind: null,
              errorMessage: null,
            }
          : {
              status: fail.to,
              rawResponse: result.rawResponse,
              errorKind: result.errorKind,
              errorMessage: result.errorMessage,
            };
      const rows = await db
        .update(feedback)
        .set({ ...values, claimedAt: null, updatedAt: sql`now()` })
        .where(ownsAttempt(item))
        .returning({ id: feedback.id });
      return rows.length === 1;
    },

    async release(item: ClaimedItem): Promise<boolean> {
      const rows = await db
        .update(feedback)
        .set({ status: release.to, claimedAt: null, updatedAt: sql`now()` })
        .where(ownsAttempt(item))
        .returning({ id: feedback.id });
      return rows.length === 1;
    },

    async retry(id: string): Promise<FeedbackRow | undefined> {
      const [row] = await db
        .update(feedback)
        .set({ status: retry.to, updatedAt: sql`now()` })
        .where(and(eq(feedback.id, id), eq(feedback.status, retry.from)))
        .returning();
      return row;
    },

    async sweepExpiredLeases(params: { leaseMs: number; maxAttempts: number }): Promise<SweptItem[]> {
      const exhausted = sql`${feedback.attemptCount} >= ${params.maxAttempts}`;
      return db
        .update(feedback)
        .set({
          status: sql`CASE WHEN ${exhausted} THEN ${fail.to}::feedback_status ELSE ${release.to}::feedback_status END`,
          errorKind: sql`CASE WHEN ${exhausted} THEN 'interrupted'::analysis_error_kind ELSE ${feedback.errorKind} END`,
          errorMessage: sql`CASE WHEN ${exhausted} THEN 'Analysis was interrupted on all ' || ${feedback.attemptCount} || ' attempts' ELSE ${feedback.errorMessage} END`,
          rawResponse: sql`CASE WHEN ${exhausted} THEN NULL ELSE ${feedback.rawResponse} END`,
          claimedAt: null,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(feedback.status, "ANALYZING"),
            sql`${feedback.claimedAt} < now() - make_interval(secs => ${params.leaseMs / 1000})`,
          ),
        )
        .returning({ id: feedback.id, status: feedback.status, attemptCount: feedback.attemptCount });
    },
  };
}

export type FeedbackRepository = ReturnType<typeof createFeedbackRepository>;
