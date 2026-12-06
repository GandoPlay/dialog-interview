import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Analyzer } from "../../src/analysis/analyzer";
import { PROMPT_VERSION } from "../../src/analysis/prompt";
import { createDb } from "../../src/db/client";
import { createFeedbackRepository } from "../../src/feedback/repository";
import { createWorkerPool, type WorkerOptions, type WorkerPool } from "../../src/worker/worker";
import { createTestPool, resetDatabase } from "../helpers/db";
import {
  capturingLogger,
  sampleAnalysis,
  scriptedAnalyzer,
  succeeded,
  untilAborted,
  waitFor,
} from "../helpers/fakes";

const pool = createTestPool();
const repo = createFeedbackRepository(createDb(pool));
const FAST: Partial<WorkerOptions> = {
  concurrency: 2,
  pollIntervalMs: 20,
  attemptDeadlineMs: 2_000,
  leaseMs: 60_000,
  sweepIntervalMs: 50,
  maxAttempts: 3,
  shutdownGraceMs: 100,
};

const running: WorkerPool[] = [];
function startWorkers(analyzer: Analyzer, options: Partial<WorkerOptions> = {}) {
  const logger = capturingLogger();
  const workers = createWorkerPool({ repo, analyzer, logger, options: { ...FAST, ...options } });
  workers.start();
  running.push(workers);
  return { workers, logger };
}

const statusOf = async (id: string) => (await repo.getById(id))?.status;

describe("worker pool (system scenarios)", () => {
  beforeEach(() => resetDatabase(pool));
  afterEach(async () => {
    await Promise.all(running.splice(0).map((workers) => workers.stop()));
  });
  afterAll(() => pool.end());

  it("takes an item from RECEIVED through ANALYZING to DONE and logs the attempt", async () => {
    const { item } = await repo.insertOrGet("Please add dark mode");
    const { logger } = startWorkers(scriptedAnalyzer(() => succeeded()));

    await waitFor(async () => (await statusOf(item.id)) === "DONE");

    expect(await repo.getById(item.id)).toMatchObject({
      analysis: sampleAnalysis,
      rawResponse: JSON.stringify(sampleAnalysis),
      attemptCount: 1,
      errorKind: null,
    });
    expect(logger.events("analysis_attempt_finished")).toEqual([
      expect.objectContaining({
        level: "info",
        obj: expect.objectContaining({ outcome: "succeeded", feedbackId: item.id, attempt: 1, promptVersion: PROMPT_VERSION }),
      }),
    ]);
  });

  it("marks invalid output FAILED with its kind, keeps the raw output, and logs it", async () => {
    const raw = '{"sentiment":"neutral","feature_requests":[{"title":"Dark mode","confidence":95}]}';
    const { item } = await repo.insertOrGet("Please add dark mode");
    const { logger } = startWorkers(
      scriptedAnalyzer(() => ({ ok: false, kind: "schema_violation", message: "confidence: Too big", raw })),
    );

    await waitFor(async () => (await statusOf(item.id)) === "FAILED");

    expect(await repo.getById(item.id)).toMatchObject({ errorKind: "schema_violation", rawResponse: raw, analysis: null });
    expect(logger.events("analysis_attempt_finished")[0]).toMatchObject({
      level: "warn",
      obj: { outcome: "failed", errorKind: "schema_violation", rawResponse: raw, rawResponseTruncated: false },
    });
  });

  it("fails an attempt that runs past the deadline as a timeout", async () => {
    const { item } = await repo.insertOrGet("slow one");
    startWorkers(scriptedAnalyzer((_content, signal) => untilAborted(signal)), { attemptDeadlineMs: 100 });

    await waitFor(async () => (await statusOf(item.id)) === "FAILED");
    expect((await repo.getById(item.id))?.errorKind).toBe("timeout");
  });

  it("analyzes a retried item again as attempt 2", async () => {
    let calls = 0;
    const { item } = await repo.insertOrGet("flaky");
    const { workers } = startWorkers(
      scriptedAnalyzer(() =>
        ++calls === 1 ? { ok: false, kind: "invalid_json", message: "Unexpected end", raw: "{" } : succeeded(),
      ),
    );
    await waitFor(async () => (await statusOf(item.id)) === "FAILED");

    await repo.retry(item.id);
    workers.wake();

    await waitFor(async () => (await statusOf(item.id)) === "DONE");
    expect((await repo.getById(item.id))?.attemptCount).toBe(2);
  });

  it("analyzes each item exactly once across two pods", async () => {
    const contents = Array.from({ length: 20 }, (_, i) => `feedback number ${i}`);
    for (const content of contents) await repo.insertOrGet(content);
    const slowSuccess = async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
      return succeeded();
    };
    const podA = scriptedAnalyzer(slowSuccess);
    const podB = scriptedAnalyzer(slowSuccess);
    startWorkers(podA, { concurrency: 3 });
    startWorkers(podB, { concurrency: 3 });

    await waitFor(async () => (await repo.list({ status: "DONE", limit: 100 })).items.length === 20);

    const analyzed = [...podA.calls, ...podB.calls];
    expect(analyzed.sort()).toEqual([...contents].sort());
    expect(podA.calls.length).toBeGreaterThan(0);
    expect(podB.calls.length).toBeGreaterThan(0);
  });

  it("recovers an item from a frozen pod through the lease and fences out the frozen pod's late result", async () => {
    const { item } = await repo.insertOrGet("contested");
    const frozenGate = Promise.withResolvers<void>();
    const newGate = Promise.withResolvers<void>();
    const frozenPod = startWorkers(
      scriptedAnalyzer(async () => {
        await frozenGate.promise;
        return succeeded({ ...sampleAnalysis, actionable_insight: "stale result" });
      }),
      { concurrency: 1, attemptDeadlineMs: 60_000, sweepIntervalMs: 60_000 },
    );
    await waitFor(async () => (await statusOf(item.id)) === "ANALYZING");

    await pool.query("UPDATE feedback SET claimed_at = now() - interval '1 hour' WHERE id = $1", [item.id]);
    startWorkers(
      scriptedAnalyzer(async () => {
        await newGate.promise;
        return succeeded();
      }),
      { concurrency: 1 },
    );
    await waitFor(async () => (await repo.getById(item.id))?.attemptCount === 2);

    frozenGate.resolve();
    await waitFor(() => frozenPod.logger.events("analysis_result_discarded").length === 1);
    expect(await repo.getById(item.id)).toMatchObject({ status: "ANALYZING", attemptCount: 2, analysis: null });

    newGate.resolve();
    await waitFor(async () => (await statusOf(item.id)) === "DONE");
    expect((await repo.getById(item.id))?.analysis).toEqual(sampleAnalysis);
  });

  it("releases owned items back to RECEIVED on shutdown", async () => {
    const { item } = await repo.insertOrGet("in flight during deploy");
    const { workers, logger } = startWorkers(scriptedAnalyzer((_content, signal) => untilAborted(signal)), {
      concurrency: 1,
      attemptDeadlineMs: 60_000,
    });
    await waitFor(async () => (await statusOf(item.id)) === "ANALYZING");

    await workers.stop();

    expect(await repo.getById(item.id)).toMatchObject({ status: "RECEIVED", attemptCount: 1, claimedAt: null });
    expect(logger.events("analysis_interrupted")).toEqual([
      expect.objectContaining({ obj: expect.objectContaining({ reason: "shutdown", released: true }) }),
    ]);
  });
});
