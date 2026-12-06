import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

const base = { DATABASE_URL: "postgres://feedback:feedback@localhost:5432/feedback" };

describe("config", () => {
  it("starts without a key when the worker is off, even with the empty key line from .env.example", () => {
    const config = loadConfig({ ...base, OPENROUTER_API_KEY: "", WORKER_ENABLED: "false" });

    expect(config.OPENROUTER_API_KEY).toBeUndefined();
    expect(config.WORKER_ENABLED).toBe(false);
  });

  it("names the missing key when the worker is on and the key is empty", () => {
    expect(() => loadConfig({ ...base, OPENROUTER_API_KEY: "" })).toThrow(
      "OPENROUTER_API_KEY is required when WORKER_ENABLED is true",
    );
  });

  it("defaults to loopback, three workers and the default model", () => {
    expect(loadConfig({ ...base, OPENROUTER_API_KEY: "key" })).toMatchObject({
      HOST: "127.0.0.1",
      WORKER_CONCURRENCY: 3,
      OPENROUTER_MODEL: "anthropic/claude-haiku-5.5",
    });
  });
});
