# Feedback Insights

A backend that accepts free-text product feedback, stores it in Postgres, and analyzes it asynchronously with an LLM. The model returns strict JSON (sentiment, feature requests with confidence, one actionable insight). Every response is validated, and invalid output marks the item `FAILED`, which can be retried.

Stack: TypeScript, Fastify, Postgres 17 with Drizzle, LangChain (`ChatOpenRouter`) as the model client, OpenRouter, zod, Vitest.

[Demo video](docs/demo/Feedback-Insights-VS-Code.mp4) (58 seconds). It starts the API, checks `/healthz`, submits feedback, submits the same text again to show deduplication, and reads the analysis.

## Setup

Requirements: Node 26 or later, pnpm 10, Docker.

```bash
pnpm install
docker compose up -d          # Postgres on 127.0.0.1:5432, creates the feedback and feedback_test databases
cp .env.example .env          # then set OPENROUTER_API_KEY
pnpm db:migrate
pnpm dev                      # API on http://127.0.0.1:3000, with 3 analysis workers
```

Without an API key, run `WORKER_ENABLED=false pnpm dev`. The API works, and new items stay `RECEIVED`.

| Command | What it does | Needs |
|---|---|---|
| `pnpm test` | 126 tests: database constraints, races, guards, worker scenarios, HTTP API, eval scoring | Postgres, no API key |
| `pnpm eval --split dev` | Runs the real model over the eval cases and prints scores | API key |
| `pnpm typecheck` | Strict TypeScript check | |

## API

| Method and path | Result |
|---|---|
| `POST /feedback` `{"content": "..."}` | `201` with a `Location` header for new feedback. `200` with the existing item for a duplicate |
| `GET /feedback?status=DONE&limit=20&cursor=...` | Newest first, with `next_cursor`. `status` and `cursor` are optional |
| `GET /feedback/:id` | One item, including the raw model response |
| `POST /feedback/:id/retry` | `202` moves a `FAILED` item back to `RECEIVED`. `409` for any other status, `404` if unknown |
| `GET /healthz` | `200` when Postgres answers, `503` otherwise |

```bash
curl -s -X POST localhost:3000/feedback -H 'content-type: application/json' \
  -d '{"content":"The export button does nothing in Firefox, and I wish I could schedule reports weekly."}'
# about 2 seconds later
curl -s 'localhost:3000/feedback?status=DONE'
```

```json
{
  "id": "bd82aa23-...",
  "status": "DONE",
  "attempt_count": 1,
  "analysis": {
    "sentiment": "negative",
    "feature_requests": [{ "title": "Scheduled weekly reports", "confidence": 0.7 }],
    "actionable_insight": "Fix the export button, which does nothing in Firefox, and evaluate adding weekly scheduled reports."
  },
  "error": null
}
```

A failed item has `analysis: null` and `error: {"kind": "...", "message": "..."}`. The kind is one of `provider_error`, `timeout`, `invalid_json`, `schema_violation` or `interrupted`. Errors share one shape, `{"error": {"code", "message"}}`.

## Design decisions and tradeoffs

Each decision has an ADR in [`docs/adr/`](docs/adr/README.md) with the alternatives we rejected.

- **No agent.** The task is one extraction call against a fixed schema, so there are no tools and no agent loop. LangChain is used only as the model client. ([ADR-0001](docs/adr/0001-foundation.md))
- **The table is the queue.** Workers claim rows with `SELECT ... FOR UPDATE SKIP LOCKED`, so several pods can run without an in-memory queue, a mutex or a broker. A worker that dies leaves a lease on `claimed_at`. After 3 minutes another worker reclaims the item, and after 3 attempts it becomes `FAILED` with `interrupted`. Every final write is fenced on `attempt_count`, so a late worker cannot overwrite a newer result. On SIGTERM a pod releases its rows. ([ADR-0004](docs/adr/0004-async-processing-and-recovery.md))
- **Invariants live in the database.** CHECK constraints enforce, for example, "`DONE` if and only if there is an analysis" and "`FAILED` has an error kind". A typed transition table makes an illegal status change fail to compile. ([ADR-0002](docs/adr/0002-data-model-and-state-machine.md))
- **One table, attempt history in logs.** Each LLM attempt emits one structured `analysis_attempt_finished` event with model, tokens, latency and error kind. Tradeoff: a retry overwrites the stored `raw_response`, so the raw output of earlier failed attempts is kept only in logs, capped at 2,000 characters. ([ADR-0002](docs/adr/0002-data-model-and-state-machine.md))
- **Guardrail: hash-based deduplication.** The content is normalized (lowercase, Unicode NFC, collapsed whitespace) and hashed with SHA-256 under a unique index. `INSERT ... ON CONFLICT DO NOTHING` makes two concurrent identical submissions produce one row, and the second caller gets the existing item. We chose it because it stops paying twice for the same analysis at the point of entry, and needs no extra infrastructure. Tradeoff: "Add dark mode" and "add dark mode please" are different rows. Dedup does not count demand. ([ADR-0003](docs/adr/0003-dedup-guardrail.md))
- **Defensive handling of AI output.** ([ADR-0005](docs/adr/0005-llm-analysis.md))
  - **Strict output.** The request asks for strict `json_schema` output, with `require_parameters` so OpenRouter routes only to hosts that support it.
  - **Our own parsing.** We parse and validate with zod ourselves and never repair output. `withStructuredOutput` would hide the difference between broken JSON and a schema violation.
  - **What is stored.** The raw text and the validated result are both persisted.
  - **Retries and deadline.** Transient provider errors are retried twice inside one attempt, and each attempt has a 90-second deadline.
  - **Manual retry.** Failed items are retried by hand through the API, so a bad prompt cannot loop on cost.
- **Prompt input safety.** Emails and phone numbers are redacted before the call, and `<feedback>` tags in user text are escaped. Attacks are tested by containment across the whole stack, not by trusting the prompt. ([ADR-0007](docs/adr/0007-evals.md))
- **Temperature is not sent.** OpenRouter lists `temperature` as unsupported on every host of the default model, and with `require_parameters` the first real call found no host at all. Strict JSON mattered more. The evals run each prompt version twice to separate real changes from variance. ([ADR-0005](docs/adr/0005-llm-analysis.md))
- **Keyset pagination with millisecond timestamps.** A JavaScript `Date` has millisecond precision. With microsecond columns, cursors skipped rows created within the same millisecond, and a test caught it (3 of 7 rows returned). ([ADR-0006](docs/adr/0006-http-api.md))

### Evals

`pnpm eval` runs the production analyzer over 15 quality cases and 6 attack cases (injections, personal data, a 5,000-character input, abuse), split into dev and holdout. It scores sentiment, feature-request recall and precision, confidence bands, containment of attacks, and direction. The full process is in the [playbook](docs/evals/playbook.md), and every prompt change is in [`evals/prompt-log.md`](evals/prompt-log.md).

| Prompt | Dev | Holdout | Note |
|---|---|---|---|
| v1 (as written by me) | 13/14 in two runs | not run | Listed "CSV export" as a request for the question "Can I export my reports to CSV?" |
| v2 (one sentence added) | 14/14 in two runs, Direction 8/8 | 7/7, Direction 5/5 | A capability question is not a feature request |

Direction is checked by a second model (`openai/gpt-6-luna`). It answers whether the titles and insight push the way the author asked. Its score counts only if it first sorts 16 labeled good and reversed analyses with no mistakes. An analysis costs about $0.00017 and takes about 2 seconds. With 15 cases, one case moves a score by about 7 points, so the evals catch large regressions, not small ones.

## AI Collaboration Log

The full session record, section by section, is in [`docs/ai-collaboration-log.md`](docs/ai-collaboration-log.md). The complete chat with Claude Code, exported from the session transcript, is in [`docs/claude-chat-log.md`](docs/claude-chat-log.md).

### Tools

- **Claude Code (Claude Opus 5.5).** The main assistant. It planned each section with me, wrote an ADR per decision, and wrote all code, tests, evals and docs.
- **Codex.** A second opinion on plans and code from Claude Code, and for research and questions.

### Prompts I relied on

Quoted with typos fixed.

1. *"Before jumping in we need to understand what we are building, so we will split it into tasks one by one and make sure we are building the correct thing. Take each main point and plan it with me. For session handover I want you to write an ADR for each section we decide."* This set the working method: no code until a section was agreed, and every decision written down so a new session could continue without the chat.
2. *"My question is more towards the workers themselves. Explain them more clearly, and of course no in-memory queue. Two pods of the same backend would break horribly."* Then: *"If the workers from two different pods access that table, is there a need to lock in a transaction or a mutex?"* This turned a single-process design into one that is safe with several pods: row locks with `SKIP LOCKED`, a lease, and fenced writes.
3. *"A user asks to add post scheduling. The model recommends removing it. Would your evaluation pass that answer? Predict the result, then show me why."* I had already tried it with a fabricated answer, and it passed. This exposed that the eval checked topic words, not meaning.

### Where the AI was wrong: a table nobody needed

**What it produced.** While designing the data model, Claude added a second table, `analysis_attempts`, with one row per LLM call, to keep the raw output of failed attempts across retries. It looked thorough, but it was vibe-coded scope. The application never reads attempt history. A second table has to stay consistent with `feedback` in every status transition, and every worker write would touch two tables.

**How I corrected it.** I asked *"What is the reason you push to add another table?"* and then *"Should this responsibility be stored in a table, or can we log it in OpenTelemetry and let the data team use it?"* Claude agreed that attempt history is analytics, not application state. The design became one `feedback` table holding the latest attempt, plus one structured log event per attempt. I asked to see an example event before accepting it.

**How it was verified.** I asked whether the one-table design still made the later sections easier. Claude walked each section and found the hardest case: a late worker overwriting a newer result. Adding `attempt_count` to the final UPDATE's WHERE clause covers it. A test freezes one worker while a newer attempt is in flight. It fails when the fence is removed and passes with it. The accepted cost is written down: a retry overwrites `raw_response`, so earlier failed outputs are only in the logs. ([ADR-0002](docs/adr/0002-data-model-and-state-machine.md))

Other corrections are in the full log:
- A `submission_count` column claimed to measure demand but only counted exact repeats.
- A startup reset would have broken a second pod.
- Attack cases were in the prompt-quality layer instead of with the guardrails.
- The eval passed an answer that reversed the request. The calibrated judge now catches it.

### What I would improve with more time

- **Count demand, not duplicates.** Group feature requests by meaning, for example with canonical titles or embeddings, so the product team sees how many users want each feature.
- **Retry transient failures automatically.** Retry `provider_error` and `timeout` with backoff, and keep invalid output as a manual retry.
- **More eval coverage.** Add layer 2 robustness tests (rewordings and translations that must not change the answer) and more cases. Use the judge for attack containment too, because forbidden-substring lists miss paraphrased payloads in the same way topic words missed the reversal.
- **Observability.** Export the attempt events through OpenTelemetry, with metrics for queue depth, failure rate by error kind, and cost.
- **Better redaction.** It misses names, street addresses and obfuscated emails ("bob at gmail dot com").
- **CI.** Run `pnpm test` on every change and `pnpm eval` on every prompt or model change. The eval already exits non-zero when a threshold fails.
