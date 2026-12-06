import { z } from "zod";

const booleanFlag = z.enum(["true", "false"]).transform((value) => value === "true");

const EnvSchema = z
  .object({
    DATABASE_URL: z.url(),
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().min(1).default("127.0.0.1"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    // .env.example ships "OPENROUTER_API_KEY=", which must read as "no key", not as an invalid key.
    OPENROUTER_API_KEY: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(1).optional()),
    OPENROUTER_MODEL: z.string().min(1).default("anthropic/claude-haiku-5.5"),
    WORKER_ENABLED: booleanFlag.default(true),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(3),
  })
  .refine((env) => !env.WORKER_ENABLED || env.OPENROUTER_API_KEY !== undefined, {
    message: "OPENROUTER_API_KEY is required when WORKER_ENABLED is true",
    path: ["OPENROUTER_API_KEY"],
  });

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
