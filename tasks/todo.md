# Feedback Insights Service: Plan

Spec: `~/Downloads/AI-Assisted-Engineering-Challenge.pdf` (3-hour timebox).

## Fixed by the user

- TypeScript backend
- LangChain for the LLM integration, OpenRouter as the provider
- Postgres for storage
- Guardrail: deduplicate identical feedback (hash-based)
- An eval suite for the analysis
- One ADR per decided section, in `docs/adr/`, for session handover

## Sections (plan, then ADR, then build)

- [x] 1. Foundation: framework, DB access and migrations, local Postgres, test runner, layout (ADR-0001)
- [x] 2. Data model and state machine (ADR-0002)
- [x] 3. Dedup guardrail (ADR-0003)
- [x] 4. Async processing and retries (ADR-0004)
- [x] 5. LLM analysis: LangChain + OpenRouter, validation, raw persistence (ADR-0005)
- [x] 6. HTTP API (ADR-0006)
- [x] 7. Evals (ADR-0007, docs/evals/playbook.md)
- [ ] 8. Submission: tests, README, AI Collaboration Log

## Build order (each unit ends in a check)

- [x] B1. Scaffold: git, pnpm, TypeScript strict, Fastify, docker-compose Postgres 17, zod config, `/healthz`. Check: server starts, `/healthz` returns 200, and 503 with Postgres stopped.
- [x] B2. Schema and migration (ADR-0002, 0003, 0004, 0006 indexes). Check: migration applies, tests show the CHECK constraints reject illegal rows.
- [x] B3. Domain and repository: normalization and hash, transition table, insert-or-get, claim, finish, retry, lease sweep, release. Check: unit tests plus race tests (two claimers, double retry, concurrent duplicate insert).
- [ ] B4. Analyzer: zod schema, redaction, tag escaping, prompt v1, `ChatOpenRouter` call, failure classification, fake analyzer. Check: guard tests (layer 3a) and one real call with the key.
- [x] B5. Worker: loops, wake, deadline, lease sweeper, graceful shutdown. Check: layer 4 scenarios, including two worker pools.
- [ ] B6. HTTP routes (ADR-0006). Check: API tests, then a curl walkthrough against the running server with the real model. API tests and a curl walkthrough with the worker off are done. The real-model walkthrough waits for `.env`, together with B4's real call.
- [ ] B7. Evals: 15 quality and 6 attack cases (AI drafts, user reviews labels), runner, scorers, reports. Layer 2 deferred (ADR-0007). Check: baseline run, thresholds recalibrated. Runner, scorers and reviewed labels are done and tested with scripted analyzers. The baseline run waits for `.env`.
- [ ] B8. Prompt loop: 1 to 3 iterations, then one holdout run. Check: entries in `evals/prompt-log.md`.
- [ ] B9. README and AI Collaboration Log. Check: a fresh clone runs by following the README alone.

B1 to B6 cover the spec. B7 and B8 are the eval work. If time runs short, cut B8 first.

## Status

B1 to B7 are built and committed one unit per commit. Every remaining check needs the real model: B4's real call, B6's real-model walkthrough, B7's baseline, and all of B8. They wait for the user to create `.env` with `OPENROUTER_API_KEY`. B9 is on hold by request.
