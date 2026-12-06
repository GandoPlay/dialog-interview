import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Analysis } from "../../src/analysis/schema";
import { createDb } from "../../src/db/client";
import { createFeedbackRepository, type ClaimedItem } from "../../src/feedback/repository";
import { createTestPool, resetDatabase } from "../helpers/db";

const pool = createTestPool();
const repo = createFeedbackRepository(createDb(pool));
const analysis: Analysis = { sentiment: "neutral", feature_requests: [], actionable_insight: "Review it." };

async function claimOne(): Promise<ClaimedItem> {
  const claimed = await repo.claimNext();
  if (!claimed) throw new Error("expected a claimable item");
  return claimed;
}

async function expireLease(id: string): Promise<void> {
  await pool.query("UPDATE feedback SET claimed_at = now() - interval '1 hour' WHERE id = $1", [id]);
}

describe("feedback repository", () => {
  beforeEach(() => resetDatabase(pool));
  afterAll(() => pool.end());

  describe("insertOrGet", () => {
    it("creates an item, then returns it unchanged for a normalized duplicate", async () => {
      const first = await repo.insertOrGet("Add dark mode");
      const second = await repo.insertOrGet("  add DARK   mode ");
      expect(first.created).toBe(true);
      expect(second).toEqual({ created: false, item: first.item });
      expect(second.item.content).toBe("Add dark mode");
    });

    it("creates exactly one row for concurrent identical submissions", async () => {
      const results = await Promise.all(Array.from({ length: 10 }, () => repo.insertOrGet("Same text")));
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(new Set(results.map((r) => r.item.id)).size).toBe(1);
    });
  });

  describe("claimNext", () => {
    it("claims the oldest RECEIVED item and stamps the attempt", async () => {
      const older = await repo.insertOrGet("first");
      await repo.insertOrGet("second");
      const claimed = await claimOne();
      expect(claimed).toEqual({ id: older.item.id, content: "first", attemptCount: 1 });
      const row = await repo.getById(claimed.id);
      expect(row?.status).toBe("ANALYZING");
      expect(row?.claimedAt).toBeInstanceOf(Date);
    });

    it("returns undefined when nothing is waiting", async () => {
      expect(await repo.claimNext()).toBeUndefined();
    });

    it("gives every item to exactly one of several concurrent claimers", async () => {
      for (let i = 0; i < 20; i++) await repo.insertOrGet(`item ${i}`);
      const claimer = async () => {
        const ids: string[] = [];
        for (let c = await repo.claimNext(); c; c = await repo.claimNext()) ids.push(c.id);
        return ids;
      };
      const claimed = (await Promise.all(Array.from({ length: 5 }, claimer))).flat();
      expect(claimed).toHaveLength(20);
      expect(new Set(claimed).size).toBe(20);
    });
  });

  describe("finish", () => {
    it("marks DONE with the analysis and raw response, clearing earlier errors", async () => {
      await repo.insertOrGet("text");
      const first = await claimOne();
      await repo.finish(first, { status: "FAILED", errorKind: "invalid_json", errorMessage: "bad", rawResponse: "{" });
      await repo.retry(first.id);
      const second = await claimOne();
      expect(second.attemptCount).toBe(2);
      expect(await repo.finish(second, { status: "DONE", analysis, rawResponse: "{...}" })).toBe(true);
      const row = await repo.getById(second.id);
      expect(row).toMatchObject({ status: "DONE", analysis, rawResponse: "{...}", errorKind: null, errorMessage: null, claimedAt: null });
    });

    it("marks FAILED with the error kind and keeps the raw output", async () => {
      await repo.insertOrGet("text");
      const claimed = await claimOne();
      await repo.finish(claimed, { status: "FAILED", errorKind: "schema_violation", errorMessage: "confidence too big", rawResponse: "{\"x\":1}" });
      expect(await repo.getById(claimed.id)).toMatchObject({
        status: "FAILED",
        errorKind: "schema_violation",
        rawResponse: "{\"x\":1}",
        analysis: null,
      });
    });

    it("drops the result of a stale attempt", async () => {
      await repo.insertOrGet("text");
      const stale = await claimOne();
      await expireLease(stale.id);
      await repo.sweepExpiredLeases({ leaseMs: 1_000, maxAttempts: 3 });
      const current = await claimOne();
      expect(await repo.finish(stale, { status: "DONE", analysis, rawResponse: "old" })).toBe(false);
      expect(await repo.getById(current.id)).toMatchObject({ status: "ANALYZING", attemptCount: 2 });
    });
  });

  describe("retry", () => {
    it("moves FAILED to RECEIVED once, even when requested twice at the same time", async () => {
      await repo.insertOrGet("text");
      const claimed = await claimOne();
      await repo.finish(claimed, { status: "FAILED", errorKind: "timeout", errorMessage: "slow", rawResponse: null });
      const results = await Promise.all([repo.retry(claimed.id), repo.retry(claimed.id)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await repo.getById(claimed.id))?.status).toBe("RECEIVED");
    });

    it("refuses items that are not FAILED", async () => {
      const { item } = await repo.insertOrGet("text");
      expect(await repo.retry(item.id)).toBeUndefined();
      const claimed = await claimOne();
      await repo.finish(claimed, { status: "DONE", analysis, rawResponse: "{}" });
      expect(await repo.retry(item.id)).toBeUndefined();
    });
  });

  describe("release", () => {
    it("returns an owned item to RECEIVED and ignores a stale claim", async () => {
      await repo.insertOrGet("text");
      const claimed = await claimOne();
      expect(await repo.release({ ...claimed, attemptCount: 99 })).toBe(false);
      expect(await repo.release(claimed)).toBe(true);
      expect(await repo.getById(claimed.id)).toMatchObject({ status: "RECEIVED", claimedAt: null });
    });
  });

  describe("sweepExpiredLeases", () => {
    it("requeues expired items, fails exhausted ones, and leaves live leases alone", async () => {
      for (const text of ["expired", "exhausted", "live"]) await repo.insertOrGet(text);
      const expired = await claimOne();
      const exhausted = await claimOne();
      const live = await claimOne();
      await pool.query("UPDATE feedback SET attempt_count = 3 WHERE id = $1", [exhausted.id]);
      await expireLease(expired.id);
      await expireLease(exhausted.id);

      const swept = await repo.sweepExpiredLeases({ leaseMs: 180_000, maxAttempts: 3 });

      expect(swept).toHaveLength(2);
      expect(await repo.getById(expired.id)).toMatchObject({ status: "RECEIVED", claimedAt: null });
      expect(await repo.getById(exhausted.id)).toMatchObject({ status: "FAILED", errorKind: "interrupted" });
      expect((await repo.getById(live.id))?.status).toBe("ANALYZING");
    });
  });

  describe("list", () => {
    it("pages newest first without gaps or repeats, including rows created in the same millisecond", async () => {
      for (let i = 0; i < 7; i++) await repo.insertOrGet(`item ${i}`);
      await pool.query(`
        UPDATE feedback f
        SET created_at = '2026-12-06T10:00:00.123Z'::timestamptz + s.n * interval '100 microseconds'
        FROM (SELECT id, row_number() OVER (ORDER BY id) AS n FROM feedback) s
        WHERE f.id = s.id`);

      const seen: string[] = [];
      let after;
      do {
        const page = await repo.list({ limit: 3, after });
        seen.push(...page.items.map((item) => item.id));
        const last = page.items.at(-1);
        after = page.hasMore && last ? { createdAt: last.createdAt, id: last.id } : undefined;
      } while (after);

      expect(seen).toHaveLength(7);
      expect(new Set(seen).size).toBe(7);
    });

    it("filters by status", async () => {
      await repo.insertOrGet("a");
      await repo.insertOrGet("b");
      await claimOne();
      const { items } = await repo.list({ status: "ANALYZING", limit: 10 });
      expect(items.map((item) => item.content)).toEqual(["a"]);
    });
  });
});
