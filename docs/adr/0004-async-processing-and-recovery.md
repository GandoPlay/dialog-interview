# ADR-0004: Async processing, retries and recovery

- Status: Accepted
- Date: 2026-12-06
- Amends: ADR-0002 (adds `claimed_at` and the `interrupted` error kind)

## Context

Submitting feedback must not block on analysis. The spec allows a simple in-process queue. The backend may run as several pods of the same image, so anything that lives in one process's memory, or assumes it is the only process, breaks. Failures must be explicit and retriable.

## Decision

### The `feedback` table is the queue

There is no separate queue. Rows waiting for analysis are rows with `status = 'RECEIVED'`, oldest first. A worker claims one with a single statement:

```sql
UPDATE feedback
SET status = 'ANALYZING',
    attempt_count = attempt_count + 1,
    claimed_at = now(),
    updated_at = now()
WHERE id = (
  SELECT id FROM feedback
  WHERE status = 'RECEIVED'
  ORDER BY created_at
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
RETURNING id, content, attempt_count;
```

Supporting partial indexes:

- `(created_at) WHERE status = 'RECEIVED'` for the claim.
- `(claimed_at) WHERE status = 'ANALYZING'` for the lease check.

### Workers

A worker is an async loop in the same Node process as the HTTP API. It spends most of its time awaiting OpenRouter, which uses no CPU, so the API stays responsive.

```ts
async function workerLoop() {
  while (!shuttingDown) {
    const item = await claimNext();
    if (!item) {
      await sleepUntilWokenOr(2_000);
      continue;
    }
    const result = await analyze(item, { deadlineMs: 90_000 });
    await finish(item.id, item.attemptCount, result);
  }
}
```

- `WORKER_CONCURRENCY` loops run per pod (default 3). Total concurrency is pods × `WORKER_CONCURRENCY`.
- `WORKER_ENABLED` (default `true`) lets a pod run the API only. API and worker pods can scale separately from one image.
- POST wakes the loops in its own pod. Loops in other pods find new rows within the 2-second poll.
- A loop claims the next row right after finishing one. It sleeps only when no row is waiting.
- `finish` is a conditional UPDATE: `WHERE id = $1 AND status = 'ANALYZING' AND attempt_count = $2`. It writes nothing if the row is no longer this attempt's.
- Each attempt has a hard 90-second deadline, retries included, enforced with an `AbortSignal` passed to LangChain.

### Concurrency control

No mutex, no explicit transactions, no advisory locks. A mutex is process-local and useless across pods.

- The claim takes a Postgres row lock for the duration of one statement. `SKIP LOCKED` sends concurrent claimers to different rows. The lock is not held during the LLM call. After the claim commits, `status = 'ANALYZING'` is the ownership marker.
- Every status change is one `UPDATE ... WHERE <expected state>`. When two statements hit the same row, Postgres serializes them and re-checks the second one's WHERE against the new row version. Exactly one wins.

| Race | Outcome |
|---|---|
| Two pods claim at once | Each gets a different row |
| Two retry clicks | First moves `FAILED → RECEIVED`, second matches nothing |
| Finish and lease expiry at once | Whichever runs first wins, the other matches nothing |
| Two identical POSTs | Unique index on `content_hash` admits one (ADR-0003) |

Every change is a single statement, so no change needs a multi-statement transaction.

### Retries

- Transient provider errors are retried inside one attempt by LangChain's client, with backoff. The status stays `ANALYZING`. Exact settings in ADR-0005.
- Whatever still fails becomes `FAILED` with its `error_kind`. Invalid output is never retried automatically, per the spec.
- A person retries through the retry endpoint (ADR-0006): conditional `FAILED → RECEIVED`.

### Recovery

- **Lease.** Every 30 seconds, every pod runs one statement over rows `WHERE status = 'ANALYZING' AND claimed_at < now() - interval '3 minutes'`. Rows with `attempt_count < 3` go back to `RECEIVED`. Rows with `attempt_count >= 3` become `FAILED` with `error_kind = 'interrupted'`, so an item that keeps killing pods still ends. The 3-minute lease is twice the 90-second attempt deadline, so a live worker never holds an expired row. Concurrent runs from several pods are harmless.
- **Graceful shutdown.** On SIGTERM a pod stops claiming, waits up to 20 seconds for in-flight attempts, aborts the rest, and releases the rows it still owns back to `RECEIVED` with the same fenced WHERE as `finish`. This fits Kubernetes' default 30-second grace period, so rolling deploys do not wait for leases.
- **A frozen pod that resumes.** Its `finish` matches no row because the item was reclaimed with a new `attempt_count`. The stale result is dropped.
- Every reset or release writes an `analysis_interrupted` log event with `reason: "lease_expired"` or `"shutdown"`.

## Alternatives considered

- **In-memory queue.** Lost on restart and invisible to other pods. Rejected.
- **Reset all `ANALYZING` rows at startup.** One pod's restart would reset rows another pod is still working on. Rejected.
- **Hold a transaction with the row lock during the LLM call.** Pins a DB connection for up to 90 seconds per item and hides `ANALYZING` from readers until commit. Rejected.
- **pg-boss or BullMQ.** A second record of job state next to `feedback.status`, plus Redis for BullMQ. Rejected.
- **`LISTEN/NOTIFY` to wake all pods.** Saves at most 2 seconds of latency. Not needed.
- **Automatic retries of `FAILED` items.** Needs backoff, a cap and per-kind rules. The client-level retries already cover the transient cases. Rejected for the timebox.

## Consequences

- A row can wait up to 2 seconds when the pod that received it is busy.
- Idle polling costs one indexed query per loop every 2 seconds.
- There is no global cap on concurrent OpenRouter calls across pods.
- Releases on shutdown count toward the 3-attempt cap, since `attempt_count` increments on every claim.

## Next

ADR-0005: LLM analysis.
