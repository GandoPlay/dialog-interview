import { existsSync } from "node:fs";
import { buildApp } from "./app";
import { loadConfig } from "./config";
import { createPool } from "./db/client";

if (existsSync(".env")) process.loadEnvFile(".env");

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const app = buildApp({
  pool,
  logger: {
    level: config.LOG_LEVEL,
    base: { service: "feedback-api" },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
  },
});

pool.on("error", (err) => app.log.error({ err }, "idle database client error"));

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  app.log.info({ signal }, "shutting down");
  await app.close();
  await pool.end();
  process.exit(0);
}

process.once("SIGTERM", (signal) => void shutdown(signal));
process.once("SIGINT", (signal) => void shutdown(signal));

await app.listen({ port: config.PORT, host: config.HOST });
