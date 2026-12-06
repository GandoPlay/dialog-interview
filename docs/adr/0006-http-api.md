# ADR-0006: HTTP API

- Status: Accepted
- Date: 2026-12-06

## Context

The spec requires submitting free-text feedback and a read endpoint that lists feedback with status and analysis. Pagination and filtering are optional. Failures must be retriable (ADR-0002, ADR-0004). Duplicates return the existing item (ADR-0003). Authentication is out of scope.

## Decision

### Endpoints

| Endpoint | Purpose | Responses |
|---|---|---|
| `POST /feedback` | Submit feedback | 201 new item with `Location`, 200 duplicate (existing item), 400 invalid input |
| `GET /feedback` | List items, newest first | 200 with one page |
| `GET /feedback/:id` | One item, for polling after submit | 200, 404 |
| `POST /feedback/:id/retry` | Retry a `FAILED` item | 202, 404, 409 if not `FAILED` |
| `GET /healthz` | Kubernetes probe, pings the database | 200, 503 |

All request and response bodies are validated with zod through `fastify-type-provider-zod` (ADR-0001).

### Item shape

Every endpoint returns items in one shape, in snake_case to match the spec:

```json
{
  "id": "8f0c2a6e-4b1d-4c7a-9e57-2f9d1b3a6c11",
  "content": "Export to CSV times out on large reports",
  "status": "DONE",
  "attempt_count": 1,
  "analysis": {
    "sentiment": "negative",
    "feature_requests": [],
    "actionable_insight": "Fix CSV export timeouts on large reports."
  },
  "error": null,
  "created_at": "2026-12-06T17:21:02.100Z",
  "updated_at": "2026-12-06T17:21:04.512Z"
}
```

- `analysis` is null unless `status` is `DONE`.
- `error` is `{ "kind": ..., "message": ... }` only when `status` is `FAILED`, otherwise null.
- `GET /feedback/:id` adds `raw_response`. The list omits it to stay small.
- `content_hash` and `claimed_at` are internal and never returned.

### POST status codes

201 for a new item and 200 for a duplicate. The body is the item either way. The feedback resource exists as soon as the request returns, and its analysis is a field that fills in later, so 201 fits better than 202.

### Input limits

`content` is a string, not blank after trimming, at most 5,000 characters. Longer input is rejected with 400. It is not truncated: cutting part of the feedback silently changes what gets analyzed, and truncation was a different guardrail option in the spec. 5,000 characters is roughly 1,250 tokens, which bounds cost and latency.

### Pagination and filtering

`GET /feedback?status=FAILED&limit=20&cursor=<opaque>`

- `status`: optional filter on one status.
- `limit`: default 20, max 100.
- `cursor`: opaque base64 of the last item's `(created_at, id)`. The query is `WHERE (created_at, id) < ($1, $2) ORDER BY created_at DESC, id DESC LIMIT limit + 1`, and the extra row decides whether `next_cursor` is set.
- Response: `{ "items": [...], "next_cursor": "..." | null }`.
- Index: `(created_at DESC, id DESC)`.

### Retry

`POST /feedback/:id/retry` runs the conditional `FAILED → RECEIVED` update (ADR-0002), wakes the local workers, and returns 202 with the item. If no row matched, it reads the item: 404 if missing, 409 `INVALID_STATE` with the current status otherwise.

### Error format

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "content must be at most 5000 characters" } }
```

Codes: `VALIDATION_ERROR` (400), `NOT_FOUND` (404), `INVALID_STATE` (409). Unexpected errors return 500 with code `INTERNAL` and no internal detail.

## Alternatives considered

- **202 Accepted on POST.** Suggests the resource itself is pending. Rejected.
- **409 on duplicates.** Rejected in ADR-0003.
- **Offset pagination.** New items shift pages between requests, so clients see items twice. Rejected.
- **Truncating long content.** Silently changes what is analyzed. Rejected.
- **`raw_response` in the list.** Bloats every page for a debugging field. Rejected.
- **OpenAPI docs via `@fastify/swagger`.** Useful but not needed for the timebox. README has curl examples.

## Consequences

- Clients poll `GET /feedback/:id` until the status is `DONE` or `FAILED`.
- The error shape is the same for every endpoint.

## Next

ADR-0007: evals.
