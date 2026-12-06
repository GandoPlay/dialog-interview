import type { AnalysisOutcome, Analyzer } from "../analysis/analyzer";
import { PROMPT_VERSION } from "../analysis/prompt";
import type { ClaimedItem, FeedbackRepository, FinishResult } from "../feedback/repository";

export interface Logger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface WorkerOptions {
  concurrency: number;
  pollIntervalMs: number;
  attemptDeadlineMs: number;
  leaseMs: number;
  sweepIntervalMs: number;
  maxAttempts: number;
  shutdownGraceMs: number;
}

export const DEFAULT_WORKER_OPTIONS: WorkerOptions = {
  concurrency: 3,
  pollIntervalMs: 2_000,
  attemptDeadlineMs: 90_000,
  leaseMs: 180_000,
  sweepIntervalMs: 30_000,
  maxAttempts: 3,
  shutdownGraceMs: 20_000,
};

const MAX_LOGGED_RAW_CHARS = 2_000;

function toFinishResult(outcome: AnalysisOutcome): FinishResult {
  return outcome.ok
    ? { status: "DONE", analysis: outcome.analysis, rawResponse: outcome.raw }
    : { status: "FAILED", errorKind: outcome.kind, errorMessage: outcome.message, rawResponse: outcome.raw };
}

export function createWorkerPool(deps: {
  repo: FeedbackRepository;
  analyzer: Analyzer;
  logger: Logger;
  options?: Partial<WorkerOptions>;
}) {
  const { repo, analyzer, logger } = deps;
  const options = { ...DEFAULT_WORKER_OPTIONS, ...deps.options };
  const sleepers = new Set<() => void>();
  const inFlight = new Map<string, AbortController>();
  let loops: Promise<void>[] = [];
  let sweepTimer: NodeJS.Timeout | undefined;
  let stopping = false;

  function wake(): void {
    for (const resume of sleepers) resume();
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const resume = () => {
        clearTimeout(timer);
        sleepers.delete(resume);
        resolve();
      };
      const timer = setTimeout(resume, ms);
      sleepers.add(resume);
    });
  }

  function logAttempt(item: ClaimedItem, outcome: AnalysisOutcome, latencyMs: number): void {
    const base = {
      event: "analysis_attempt_finished",
      feedbackId: item.id,
      attempt: item.attemptCount,
      model: analyzer.model,
      promptVersion: PROMPT_VERSION,
      latencyMs: Math.round(latencyMs),
      inputTokens: outcome.usage?.inputTokens,
      outputTokens: outcome.usage?.outputTokens,
      providerRequestId: outcome.providerRequestId,
    };
    if (outcome.ok) {
      logger.info({ ...base, outcome: "succeeded" }, "analysis attempt succeeded");
      return;
    }
    logger.warn(
      {
        ...base,
        outcome: "failed",
        errorKind: outcome.kind,
        errorMessage: outcome.message,
        rawResponse: outcome.raw?.slice(0, MAX_LOGGED_RAW_CHARS) ?? null,
        rawResponseChars: outcome.raw?.length ?? 0,
        rawResponseTruncated: (outcome.raw?.length ?? 0) > MAX_LOGGED_RAW_CHARS,
      },
      "analysis attempt failed",
    );
  }

  async function releaseForShutdown(item: ClaimedItem): Promise<void> {
    const released = await repo.release(item);
    logger.warn(
      { event: "analysis_interrupted", feedbackId: item.id, attempt: item.attemptCount, reason: "shutdown", released },
      "analysis interrupted by shutdown",
    );
  }

  async function runAttempt(item: ClaimedItem): Promise<void> {
    const shutdown = new AbortController();
    inFlight.set(item.id, shutdown);
    try {
      if (stopping) return await releaseForShutdown(item);

      const started = performance.now();
      const outcome = await analyzer.analyze(item.content, {
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(options.attemptDeadlineMs)]),
      });
      if (shutdown.signal.aborted) return await releaseForShutdown(item);

      logAttempt(item, outcome, performance.now() - started);
      const written = await repo.finish(item, toFinishResult(outcome));
      if (!written) {
        logger.warn(
          { event: "analysis_result_discarded", feedbackId: item.id, attempt: item.attemptCount },
          "attempt no longer owns the item, result discarded",
        );
      }
    } catch (err) {
      logger.error({ err, feedbackId: item.id, attempt: item.attemptCount }, "attempt crashed, lease will recover it");
    } finally {
      inFlight.delete(item.id);
    }
  }

  async function loop(): Promise<void> {
    while (!stopping) {
      try {
        const item = await repo.claimNext();
        if (item) await runAttempt(item);
        else await sleep(options.pollIntervalMs);
      } catch (err) {
        logger.error({ err }, "claiming failed");
        await sleep(options.pollIntervalMs);
      }
    }
  }

  async function sweep(): Promise<void> {
    try {
      const swept = await repo.sweepExpiredLeases({ leaseMs: options.leaseMs, maxAttempts: options.maxAttempts });
      for (const item of swept) {
        logger.warn(
          { event: "analysis_interrupted", feedbackId: item.id, attempt: item.attemptCount, reason: "lease_expired", status: item.status },
          "analysis lease expired",
        );
      }
      if (swept.some((item) => item.status === "RECEIVED")) wake();
    } catch (err) {
      logger.error({ err }, "lease sweep failed");
    }
  }

  return {
    wake,

    start(): void {
      stopping = false;
      void sweep();
      sweepTimer = setInterval(() => void sweep(), options.sweepIntervalMs);
      loops = Array.from({ length: options.concurrency }, () => loop());
    },

    async stop(): Promise<void> {
      stopping = true;
      clearInterval(sweepTimer);
      wake();
      const drained = Promise.all(loops);
      let graceTimer: NodeJS.Timeout | undefined;
      const graceOver = new Promise<"grace over">((resolve) => {
        graceTimer = setTimeout(resolve, options.shutdownGraceMs, "grace over");
      });
      const first = await Promise.race([drained, graceOver]);
      clearTimeout(graceTimer);
      if (first === "grace over") {
        for (const controller of inFlight.values()) controller.abort(new Error("shutdown"));
        await drained;
      }
    },
  };
}

export type WorkerPool = ReturnType<typeof createWorkerPool>;
