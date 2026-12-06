import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestPool, resetDatabase } from "../helpers/db";

const pool = createTestPool();
const validAnalysis = { sentiment: "positive", feature_requests: [], actionable_insight: "Keep it up." };

function insert(columns: Record<string, unknown>) {
  const row = { content: "feedback", content_hash: randomUUID(), ...columns };
  const names = Object.keys(row);
  const placeholders = names.map((_, index) => `$${index + 1}`);
  return pool.query(
    `INSERT INTO feedback (${names.join(", ")}) VALUES (${placeholders.join(", ")})`,
    Object.values(row),
  );
}

describe("feedback table constraints", () => {
  beforeEach(() => resetDatabase(pool));
  afterAll(() => pool.end());

  it("accepts a new item with defaults", async () => {
    await insert({});
    const { rows } = await pool.query("SELECT status, attempt_count FROM feedback");
    expect(rows).toEqual([{ status: "RECEIVED", attempt_count: 0 }]);
  });

  it("accepts a DONE item with an analysis and no error", async () => {
    await expect(insert({ status: "DONE", analysis: validAnalysis })).resolves.toBeDefined();
  });

  it.each([
    ["DONE without an analysis", { status: "DONE" }, "feedback_done_iff_analysis"],
    ["an analysis on a RECEIVED item", { analysis: validAnalysis }, "feedback_done_iff_analysis"],
    ["an analysis on a FAILED item", { status: "FAILED", error_kind: "timeout", analysis: validAnalysis }, "feedback_done_iff_analysis"],
    ["DONE with an error kind", { status: "DONE", analysis: validAnalysis, error_kind: "timeout" }, "feedback_done_has_no_error"],
    ["FAILED without an error kind", { status: "FAILED" }, "feedback_failed_has_error"],
    ["ANALYZING without claimed_at", { status: "ANALYZING" }, "feedback_analyzing_is_claimed"],
    ["a negative attempt count", { attempt_count: -1 }, "feedback_attempt_count_nonnegative"],
  ])("rejects %s", async (_name, columns, constraint) => {
    await expect(insert(columns)).rejects.toMatchObject({ constraint });
  });

  it("rejects a second row with the same content hash", async () => {
    await insert({ content_hash: "same" });
    await expect(insert({ content_hash: "same" })).rejects.toMatchObject({
      constraint: "feedback_content_hash_key",
    });
  });
});
