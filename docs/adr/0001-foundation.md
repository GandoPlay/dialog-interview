# ADR-0001: Foundation

- Status: Accepted
- Date: 2026-12-06

## Context

The challenge asks for a small TypeScript backend that stores feedback in a database and analyzes it with an LLM, built in a 3-hour timebox. A reviewer must be able to run it locally with little setup. Input crosses two untrusted boundaries: HTTP requests and LLM output. Both need validation.

The user fixed these constraints up front: TypeScript, Postgres, LangChain for the LLM integration, and OpenRouter as the model provider.

## Decision

| Concern | Choice |
|---|---|
| Runtime | Node 26, pnpm 10, TypeScript in strict mode, ESM |
| Dev tooling | `tsx` to run in development, `tsc --noEmit` to type check |
| HTTP | Fastify with zod schemas (`fastify-type-provider-zod`) |
| Validation | zod at both boundaries: HTTP input and LLM output |
| Database | Postgres 17 in `docker-compose.yml` |
| DB access | Drizzle ORM, with drizzle-kit generating SQL migrations that are committed |
| Tests | Vitest. Integration tests run against a separate `feedback_test` database in the same Postgres container. Tests replace the LLM with a stub. |
| LLM | LangChain as the model client and structured-output layer, pointed at OpenRouter. No agent and no tools. Details in ADR-0005. |

Provisional layout, adjusted as later ADRs land:

```
src/
  config.ts      environment parsing with zod
  db/            Drizzle schema, client, migrations
  feedback/      domain types, status transitions, repository
  analysis/      LLM client, prompt, output schema
  worker/        background analysis loop
  http/          Fastify routes
  server.ts
evals/           eval dataset and runner
test/
docs/adr/
```

## Why no agent

The spec needs one extraction call per feedback item: text goes in, strict JSON comes out. The model needs no outside data, so it needs no tools, and it never chooses a next step, so it needs no loop. An agent would add latency and nondeterminism and make failures harder to classify. The queue, status changes, retries, dedup and validation live in our code, where they are deterministic and testable.

## Alternatives considered

- **Express.** More familiar, but it has no built-in request validation, so we would wire zod by hand.
- **Kysely or plain `pg`.** Both work. Kysely has no schema-to-migration tooling, and plain `pg` means hand-written row types.
- **SQLite.** The spec allows it, but the user chose Postgres. Postgres also gives us `FOR UPDATE SKIP LOCKED` and partial unique indexes, which later sections may use.
- **A LangChain agent with tools.** Rejected for the reasons above.

## Consequences

- One schema library covers both boundaries, so the HTTP and LLM layers share one style.
- Reviewer setup is `docker compose up -d`, `pnpm install`, `pnpm db:migrate`, `pnpm dev`.
- Drizzle adds its own migration workflow. Migrations are plain SQL files in the repo, so a reviewer can read them without knowing Drizzle.

## Next

ADR-0002: data model and state machine.
