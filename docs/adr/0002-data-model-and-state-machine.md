# ADR-0002: Data model and state machine

- Status: Accepted, amended by ADR-0004
- Date: 2026-12-06

## Context

Each feedback item needs `id`, `content`, `status`, `created_at` and `updated_at`. Status moves `RECEIVED → ANALYZING → DONE | FAILED`. Failures must be explicit and retriable. We must persist the raw AI response and the validated result. The graders judge data and state consistency directly.

## Decision

### One table

All application state lives in a single `feedback` table.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid | Primary key, `gen_random_uuid()` |
| `content` | text | Stored as submitted |
| `content_hash` | text | Unique. Rules in ADR-0003 |
| `status` | enum `feedback_status` | `RECEIVED`, `ANALYZING`, `DONE`, `FAILED` |
| `analysis` | jsonb, nullable | Validated result. Set only when `DONE` |
| `raw_response` | text, nullable | Raw output of the most recent finished attempt. Null when the provider returned nothing |
| `error_kind` | enum `analysis_error_kind`, nullable | `provider_error`, `timeout`, `invalid_json`, `schema_violation`, `interrupted` (ADR-0004) |
| `error_message` | text, nullable | Human-readable detail for `error_kind` |
| `attempt_count` | int, default 0 | Incremented when the worker claims the item |
| `claimed_at` | timestamptz, nullable | Set when the worker claims the item. Drives the lease (ADR-0004) |
| `created_at`, `updated_at` | timestamptz | Every UPDATE sets `updated_at = now()` |

`raw_response`, `error_kind` and `error_message` describe the most recent finished attempt. The next finished attempt overwrites all three, including setting them to null.

### Invariants enforced by the database

```sql
CHECK ((status = 'DONE') = (analysis IS NOT NULL))
CHECK (status <> 'DONE'   OR error_kind IS NULL)
CHECK (status <> 'FAILED' OR error_kind IS NOT NULL)
CHECK (attempt_count >= 0)
```

A `DONE` row without a result, a `FAILED` row without a reason, and a result on a non-`DONE` row are all rejected by Postgres, not just by application code.

### Status transitions

| From | To | Trigger |
|---|---|---|
| `RECEIVED` | `ANALYZING` | Worker claims the item. Same UPDATE increments `attempt_count` |
| `ANALYZING` | `DONE` | Output passed validation. Sets `analysis` and `raw_response`, clears error fields |
| `ANALYZING` | `FAILED` | Provider error, timeout, unparseable JSON or schema mismatch. Sets error fields and any `raw_response` |
| `FAILED` | `RECEIVED` | Explicit retry request |
| `ANALYZING` | `RECEIVED` | Lease expired with fewer than 3 attempts, or the pod released it on shutdown (ADR-0004) |
| `ANALYZING` | `FAILED` | Lease expired after 3 attempts. `error_kind = 'interrupted'` (ADR-0004) |

`DONE` is terminal.

Rules:

- The allowed transitions are one TypeScript table. The repository checks it and tests cover it.
- Every transition is a single conditional UPDATE: `... WHERE id = $1 AND status = <expected>`. Zero affected rows means another actor moved the item first, and the caller stops. Concurrent workers or double retry clicks cannot both win.
- Finishing an attempt also matches on the attempt number the worker claimed: `AND attempt_count = <claimed>`. A late worker whose item was reclaimed matches no row, so it cannot overwrite a newer result.
- A retry moves `FAILED` to `RECEIVED`, never straight to `ANALYZING`. Only the worker sets `ANALYZING`, so analysis has a single entry point.

### Attempt history goes to logs, not the database

The database holds what the application needs to run. History of earlier attempts is for people analyzing the system, so it goes to structured logs (pino, bundled with Fastify). The worker writes one event per finished attempt:

```json
{
  "level": 40,
  "time": "2026-12-06T17:22:10.087Z",
  "service": "feedback-api",
  "event": "analysis_attempt_finished",
  "feedbackId": "8f0c2a6e-4b1d-4c7a-9e57-2f9d1b3a6c11",
  "attempt": 1,
  "model": "<model id, ADR-0005>",
  "outcome": "failed",
  "errorKind": "schema_violation",
  "errorMessage": "feature_requests[0].confidence: Too big: expected number to be <=1",
  "latencyMs": 2210,
  "inputTokens": 398,
  "outputTokens": 120,
  "providerRequestId": "gen-1765041730-d4e5f6",
  "rawResponse": "{\"sentiment\":\"negative\", ...}",
  "rawResponseChars": 178,
  "rawResponseTruncated": false,
  "msg": "analysis attempt failed"
}
```

- `outcome` is `succeeded` or `failed`. Successes log at info (30), failures at warn (40).
- `rawResponse` appears only on failures and is capped at a fixed length. A successful raw response stays in the database because `DONE` is terminal.
- The feedback text is never logged. Consumers join on `feedbackId`.
- `providerRequestId` is OpenRouter's generation id, for cost lookup.
- Field names map onto OpenTelemetry span attributes, including the GenAI conventions such as `gen_ai.request.model` and `gen_ai.usage.input_tokens`.

## Alternatives considered

- **An `analysis_attempts` table** with one row per LLM call. Keeps full history queryable in SQL. Rejected because the history is analytics, not application state. It also adds a second table to keep consistent with `feedback` in every transition.
- **Full OpenTelemetry now.** Needs an SDK, a collector and an exporter, and a reviewer could not see the data without that infrastructure. Deferred to "with more time".
- **A jsonb array of attempts on the row.** Grows without bound and is awkward to query. Rejected.

## Consequences

- A retry overwrites the previous `raw_response` in the database. The log event is the only record of earlier attempts.
- Logs may be sampled or expire. A complete failure history for evals would need an unsampled export.
- Raw model output can echo user content, so the logged copy is capped and treated as user data.
- Crash recovery uses a lease on `claimed_at`, added by ADR-0004.
- The read API reads one table with no joins.

## Next

ADR-0003: dedup guardrail.
