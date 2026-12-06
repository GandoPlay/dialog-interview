# ADR-0003: Dedup guardrail

- Status: Accepted
- Date: 2026-12-06

## Context

The spec asks for one guardrail from four options and an explanation of the choice. The user chose hash-based deduplication of identical feedback.

## Why dedup over the other options

- The most common duplicate is the same request sent twice, from a double click or a client retry after a network error. Dedup stops it from creating a second row and a second LLM call.
- A unique index in Postgres enforces it, so it holds when identical requests arrive concurrently. An in-memory rate limiter only holds within one process.
- Dedup makes a result cache redundant, because identical content already maps to one row and one analysis.
- Rate limiting and truncation control cost by delaying, rejecting or cutting real work. Dedup only skips work already done.

## Decision

### What counts as identical

Before hashing, the content is normalized:

1. Unicode NFC, so visually identical characters are byte-identical.
2. Trim leading and trailing whitespace.
3. Collapse runs of whitespace into one space.
4. Lowercase.

Punctuation and wording are kept. "Add dark mode" and "add  DARK mode " are identical. "add. dark mode" and "Add dark mode please" are not.

`content_hash` is the SHA-256 hex digest of the normalized text, computed in TypeScript so the rules are unit-tested. `content` is stored exactly as submitted.

### Storage

`feedback.content_hash` (ADR-0002) has a unique index. There is no duplicate counter.

### Insert flow

```sql
INSERT INTO feedback (content, content_hash)
VALUES ($1, $2)
ON CONFLICT (content_hash) DO NOTHING
RETURNING *;
```

- A row comes back: the item is new and goes to the analysis queue.
- No row comes back: fetch the existing row by `content_hash` and return it.

Application code never checks for existence before inserting, so concurrent identical requests cannot both create a row.

### What a duplicate returns

The existing item, unchanged, with a success status (exact codes in ADR-0006).

| Existing status | Caller receives |
|---|---|
| `RECEIVED` or `ANALYZING` | The item, still in progress |
| `DONE` | The item with its analysis |
| `FAILED` | The item with its error. The caller uses the retry endpoint |

POST never changes the status of an existing item. Retries keep one entry point (ADR-0002).

### Logging

Every POST writes one event:

```json
{ "event": "feedback_submitted", "feedbackId": "...", "duplicate": true }
```

Exact-repeat counts, if anyone wants them, come from these events.

## Alternatives considered

- **Exact-byte hashing.** Trailing spaces or case would create separate items that get the same analysis. Rejected.
- **Stripping punctuation.** Merges "add. dark mode" with "add dark mode" but still not with "add dark mode please". Gains little and makes "identical" harder to explain. Rejected.
- **A `submission_count` column.** Counts only exact repeats after normalization. It looks like a demand signal but is not one, since different users rarely type the same words. Rejected in favor of the log event.
- **409 Conflict on duplicates.** Forces every client to handle an error for a normal request. Rejected.
- **Treating a resubmitted FAILED item as a retry.** Hides a status change inside POST. Rejected.
- **Semantic dedup (embeddings).** Not hash-based, and out of scope for the timebox.

## Consequences

- Dedup is global, since there is no authentication.
- Dedup does not answer the product question "how many users want feature X". That needs grouping feature requests by meaning, listed under "with more time" in the README. ADR-0005 asks the model for short canonical feature titles to make simple grouping more useful.

## Next

ADR-0004: async processing and retries.
