import { existsSync } from "node:fs";
import { createOpenRouterAnalyzer } from "./analysis/analyzer";
import { buildApp } from "./app";
import { loadConfig } from "./config";
import { createDb, createPool } from "./db/client";
import { createFeedbackRepository } from "./feedback/repository";
import { createWorkerPool, type WorkerPool } from "./worker/worker";

if (existsSync(".env")) process.loadEnvFile(".env");

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const repo = createFeedbackRepository(createDb(pool));
let workers: WorkerPool | undefined;

const app = buildApp({
  pool,
  repo,
  wake: () => workers?.wake(),
  logger: {
    level: config.LOG_LEVEL,
    base: { service: "feedback-api" },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
  },
});

pool.on("error", (err) => app.log.error({ err }, "idle database client error"));

const apiKey = config.OPENROUTER_API_KEY;
if (config.WORKER_ENABLED && apiKey) {
  workers = createWorkerPool({
    repo,
    analyzer: createOpenRouterAnalyzer({ apiKey, model: config.OPENROUTER_MODEL }),
    logger: app.log.child({ component: "worker" }),
    options: { concurrency: config.WORKER_CONCURRENCY },
  });
}

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  app.log.info({ signal }, "shutting down");
  await app.close();
  await workers?.stop();
  await pool.end();
  process.exit(0);
}

process.once("SIGTERM", (signal) => void shutdown(signal));
process.once("SIGINT", (signal) => void shutdown(signal));

await app.listen({ port: config.PORT, host: config.HOST });
workers?.start();
app.log.info({ workers: workers ? config.WORKER_CONCURRENCY : 0, model: config.OPENROUTER_MODEL }, "service started");
