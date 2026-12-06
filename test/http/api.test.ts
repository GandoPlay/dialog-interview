import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app";
import { createDb } from "../../src/db/client";
import { createFeedbackRepository, type FeedbackRepository } from "../../src/feedback/repository";
import { createWorkerPool } from "../../src/worker/worker";
import { createTestPool, resetDatabase } from "../helpers/db";
import { capturingLogger, sampleAnalysis, scriptedAnalyzer, succeeded, waitFor } from "../helpers/fakes";

const pool = createTestPool();
const repo = createFeedbackRepository(createDb(pool));
const wake = vi.fn();
const app = buildApp({ pool, repo, wake });

const submit = (content: unknown) => app.inject({ method: "POST", url: "/feedback", payload: { content } });

async function markDone(content: string) {
  const { item } = await repo.insertOrGet(content);
  const claimed = await repo.claimNext();
  expect(claimed?.id).toBe(item.id);
  await repo.finish(claimed!, { status: "DONE", analysis: sampleAnalysis, rawResponse: JSON.stringify(sampleAnalysis) });
  return item.id;
}

async function markFailed(content: string) {
  const { item } = await repo.insertOrGet(content);
  const claimed = await repo.claimNext();
  expect(claimed?.id).toBe(item.id);
  await repo.finish(claimed!, {
    status: "FAILED",
    errorKind: "schema_violation",
    errorMessage: "sentiment: Invalid option",
    rawResponse: '{"sentiment":"angry"}',
  });
  return item.id;
}

afterAll(() => pool.end());

describe("HTTP API", () => {
  beforeEach(async () => {
    await resetDatabase(pool);
    wake.mockClear();
  });
  afterAll(() => app.close());

  describe("POST /feedback", () => {
    it("stores new feedback as RECEIVED, returns 201 with a Location, and wakes the workers", async () => {
      const res = await submit("Please add dark mode");

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(res.headers.location).toBe(`/feedback/${body.id}`);
      expect(body).toMatchObject({
        content: "Please add dark mode",
        status: "RECEIVED",
        attempt_count: 0,
        analysis: null,
        error: null,
      });
      expect(wake).toHaveBeenCalledTimes(1);
    });

    it("returns the existing item with 200 for a duplicate and does not wake the workers again", async () => {
      const first = (await submit("Please add dark mode")).json();
      const res = await submit("  PLEASE add   dark mode ");

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: first.id, content: "Please add dark mode" });
      expect(wake).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["missing content", undefined],
      ["blank content", "   \n\t "],
      ["non-string content", 42],
      ["content over 5000 characters", "a".repeat(5_001)],
    ])("rejects %s with a 400 VALIDATION_ERROR and stores nothing", async (_case, content) => {
      const res = await submit(content);

      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
      expect((await repo.list({ limit: 10 })).items).toHaveLength(0);
      expect(wake).not.toHaveBeenCalled();
    });

    it("rejects a malformed JSON body with a 400 VALIDATION_ERROR", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/feedback",
        headers: { "content-type": "application/json" },
        payload: '{"content": ',
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
    });
  });

  describe("GET /feedback", () => {
    it("walks every item newest first through next_cursor", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push((await submit(`feedback number ${i}`)).json().id);

      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const url: string = `/feedback?limit=2${cursor ? `&cursor=${cursor}` : ""}`;
        const page = (await app.inject({ method: "GET", url })).json();
        expect(page.items.length).toBeLessThanOrEqual(2);
        seen.push(...page.items.map((item: { id: string }) => item.id));
        cursor = page.next_cursor;
      } while (cursor);

      expect(seen).toEqual(ids.reverse());
    });

    it("filters by status and shows the analysis of DONE items", async () => {
      const doneId = await markDone("Please add dark mode");
      await submit("still waiting");

      const res = await app.inject({ method: "GET", url: "/feedback?status=DONE" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        items: [expect.objectContaining({ id: doneId, status: "DONE", analysis: sampleAnalysis, error: null })],
        next_cursor: null,
      });
    });

    it("shows the error of FAILED items and no analysis", async () => {
      const failedId = await markFailed("Please add dark mode");

      const [item] = (await app.inject({ method: "GET", url: "/feedback" })).json().items;

      expect(item).toMatchObject({
        id: failedId,
        status: "FAILED",
        analysis: null,
        error: { kind: "schema_violation", message: "sentiment: Invalid option" },
      });
      expect(item).not.toHaveProperty("raw_response");
    });

    it.each([
      ["an unknown status", "status=PENDING"],
      ["a zero limit", "limit=0"],
      ["a limit over 100", "limit=101"],
      ["a non-numeric limit", "limit=ten"],
      ["a cursor that is not base64 JSON", "cursor=not-a-cursor"],
      ["a cursor with a bad id", `cursor=${Buffer.from('{"createdAt":"2026-12-06T00:00:00.000Z","id":"x"}').toString("base64url")}`],
    ])("rejects %s with a 400 VALIDATION_ERROR", async (_case, query) => {
      const res = await app.inject({ method: "GET", url: `/feedback?${query}` });

      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
    });
  });

  describe("GET /feedback/:id", () => {
    it("returns the item with its raw model response", async () => {
      const id = await markFailed("Please add dark mode");

      const res = await app.inject({ method: "GET", url: `/feedback/${id}` });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id, status: "FAILED", raw_response: '{"sentiment":"angry"}' });
    });

    it("returns 404 NOT_FOUND for an unknown id and 400 for an id that is not a UUID", async () => {
      const missing = await app.inject({ method: "GET", url: `/feedback/${crypto.randomUUID()}` });
      const malformed = await app.inject({ method: "GET", url: "/feedback/123" });

      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.code).toBe("NOT_FOUND");
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json().error.code).toBe("VALIDATION_ERROR");
    });
  });

  describe("POST /feedback/:id/retry", () => {
    it("moves a FAILED item back to RECEIVED with 202 and wakes the workers", async () => {
      const id = await markFailed("Please add dark mode");

      const res = await app.inject({ method: "POST", url: `/feedback/${id}/retry` });

      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ id, status: "RECEIVED", attempt_count: 1, error: null });
      expect(wake).toHaveBeenCalledTimes(1);
    });

    it("refuses with 409 INVALID_STATE when the item is not FAILED", async () => {
      const id = await markDone("Please add dark mode");

      const res = await app.inject({ method: "POST", url: `/feedback/${id}/retry` });

      expect(res.statusCode).toBe(409);
      expect(res.json().error).toEqual({
        code: "INVALID_STATE",
        message: "only FAILED items can be retried, this item is DONE",
      });
      expect(wake).not.toHaveBeenCalled();
    });

    it("returns 404 NOT_FOUND for an unknown id", async () => {
      const res = await app.inject({ method: "POST", url: `/feedback/${crypto.randomUUID()}/retry` });

      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("NOT_FOUND");
    });
  });

  it("answers an unknown route with 404 NOT_FOUND", async () => {
    const res = await app.inject({ method: "GET", url: "/nope" });

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("hides the cause of an unexpected failure behind a 500 INTERNAL", async () => {
    const broken = {
      ...repo,
      insertOrGet: () => Promise.reject(new Error("connection to 10.0.0.5 failed for user admin")),
    } satisfies FeedbackRepository;
    const brokenApp = buildApp({ pool, repo: broken, wake });

    const res = await brokenApp.inject({ method: "POST", url: "/feedback", payload: { content: "hi" } });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: "INTERNAL", message: "internal server error" } });
    await brokenApp.close();
  });
});

describe("HTTP API with a running worker pool", () => {
  const workers = createWorkerPool({
    repo,
    analyzer: scriptedAnalyzer(() => succeeded()),
    logger: capturingLogger(),
    options: { concurrency: 1, pollIntervalMs: 60_000, sweepIntervalMs: 60_000, shutdownGraceMs: 100 },
  });
  const liveApp = buildApp({ pool, repo, wake: () => workers.wake() });

  beforeEach(() => resetDatabase(pool));
  afterEach(async () => {
    await workers.stop();
    await liveApp.close();
  });

  it("analyzes a submitted item and serves the result, woken by the submit rather than the poll", async () => {
    workers.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const { id } = (await liveApp.inject({ method: "POST", url: "/feedback", payload: { content: "Add dark mode" } })).json();

    await waitFor(async () => {
      const res = await liveApp.inject({ method: "GET", url: `/feedback/${id}` });
      return res.json().status === "DONE";
    }, 2_000);
    const item = (await liveApp.inject({ method: "GET", url: `/feedback/${id}` })).json();
    expect(item).toMatchObject({ status: "DONE", attempt_count: 1, analysis: sampleAnalysis, error: null });
    expect(JSON.parse(item.raw_response)).toEqual(sampleAnalysis);
  });
});
