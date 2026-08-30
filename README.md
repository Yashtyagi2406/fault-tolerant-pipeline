# Fault-Tolerant Data Processing System

A small ingestion → normalization → dedup → aggregation pipeline for unreliable
client events, plus a UI to drive it manually and watch each stage react.

## Running it

```
cd backend
npm install
npm start          # http://localhost:4000
```

The frontend is a static file served by the same Express app — just open
`http://localhost:4000` in a browser once the server is running. No build
step, no Docker, no separate frontend server.

## How it's structured

```
backend/
  normalize.js      # raw event -> canonical event (pure function, no I/O)
  idempotency.js     # derives a dedup key from raw request content
  store.js           # in-memory "tables": raw_log, processed_events, rejected_events
  aggregate.js        # reads processed_events only; filters + group-bys
  server.js          # HTTP layer that wires the above together
frontend/
  index.html         # manual event submission, failure toggle, three live panels
```

`normalize.js` and `aggregate.js` take plain objects in and return plain
objects out — no Express, no store. They're testable in isolation and
reusable outside the HTTP layer (e.g. a future batch reprocessing job).

## What assumptions did you make?

- **A "retry" means the client resends an identical payload.** The brief
  says clients "may resend events" and "may fail mid-request" — the
  realistic version of that is a client that never got an ack and replays
  the exact request it already has, not one that regenerates a new event
  with the same *meaning* but different bytes (different key ordering,
  a slightly different timestamp, etc). I derive the idempotency key from
  the raw request body's content, not from any client-supplied ID, since
  the brief explicitly says no unique ID is guaranteed.
- **Two logically different raw payloads that happen to normalize to the
  same canonical event are treated as two separate events**, not deduped
  against each other. Deduping on the *normalized* result would silently
  merge legitimately distinct submissions; I only wanted to collapse true
  retries, so the key is computed pre-normalization.
- **In-memory storage is an acceptable stand-in for a real database for
  this exercise.** The brief says not to over-engineer infrastructure. The
  storage layer (`store.js`) is shaped like DB tables specifically so that
  swapping in Postgres is a mechanical change (see "what would break
  first," below) rather than a redesign.
- **The "simulate failure" toggle models a DB write that fails *after*
  validation but *before* commit** — the exact sequence given in the
  assignment's partial-failure scenario (received → validated → DB write
  fails → client retries). It's a request-level flag (`__simulateFailure`
  in the body) rather than a global random-failure mode, so it's
  reproducible for a demo instead of flaky.
- **"Aggregated outputs" means running totals/counts by client and by
  metric**, filterable by client and time range, since the brief doesn't
  specify exact metrics beyond "totals, counts."

## How does your system prevent double counting?

Every incoming request is deduplicated *before* it's normalized or
committed, using a key derived from a SHA-256 hash of the raw request body
(sorted keys, so field order doesn't matter). Three things follow from
doing the check that early:

1. **The raw event is always persisted first**, unconditionally, keyed by
   that same hash. So even a byte-identical resend just no-ops on this
   step — it doesn't create a second raw log entry.
2. **Before doing any normalization work, the server checks whether this
   key has already been committed to `processed_events` or
   `rejected_events`.** If it has, the cached outcome is returned
   immediately (`already_processed` / `already_rejected`) and nothing is
   reprocessed. This is what actually stops double counting — not
   "try not to write twice," but "know we've already resolved this
   request before touching the aggregate-affecting state at all."
3. **The commit itself is idempotent by construction**: `store.js`'s
   `commitProcessed` checks the map again immediately before writing. In
   a real database this would be `INSERT ... ON CONFLICT (idempotency_key)
   DO NOTHING` inside the same transaction as the write — a unique
   constraint doing the enforcement, not application logic that could
   race.

This also covers the case where the DB write actually *succeeded* but the
acknowledgement was lost (classic at-least-once delivery): the retry finds
the key already in `processed_events` at step 2 and returns the existing
record — no reprocessing, no second increment to any aggregate.

## What happens if the database fails mid-request?

Walking through the exact sequence from the brief:

1. Event is received → **written to `raw_log` immediately**, before
   validation. This step is cheap and, in this implementation, doesn't
   fail — it's an append keyed by the idempotency hash. In a real system
   this would be a lightweight, high-durability write (e.g. an
   append-only log or a message queue) kept separate from the heavier
   aggregate-affecting write, specifically so it's very unlikely to be the
   thing that fails.
2. Event is validated / normalized. If it fails validation, that's a
   deterministic outcome of the *content*, not a transient DB failure — it
   goes to `rejected_events` and future retries of the same bad payload
   just return the same rejection instead of re-validating every time.
3. **Database write fails** (`commitProcessed` throws when
   `simulateFailure` is set). Nothing is written to `processed_events`.
   The event now exists only in `raw_log` — visible in the UI's "Pending"
   panel — and the API returns `500 { status: "db_write_failed",
   retryable: true }`.
4. **Client retries the request.** Because the retry is byte-identical,
   it hashes to the same idempotency key. `raw_log` already has it (no-op).
   `processed_events` does not (the failed write never landed). So the
   server re-normalizes (cheap, deterministic) and attempts the commit
   again. If the underlying failure was transient, this attempt succeeds
   and the event is committed exactly once. If it keeps failing, the
   client keeps getting a retryable 500 and no data is ever lost or
   double-processed in the meantime — it just sits in `raw_log` until a
   successful commit or an operator intervenes.

At no point does a failed DB write leave a half-committed record: the
commit function only ever writes to `processed_events` on full success, so
there's no window where an aggregate query could see a partial event.

## What would break first at scale?

**The in-memory store.** Everything here lives in `Map`s inside a single
Node process: it has no persistence across restarts, no concurrent-writer
safety beyond JS's single-threaded event loop, and every table scan for
aggregation is O(n) with no indexes. The first real bottleneck would be
`aggregate.js` iterating the full `processed_events` list on every
request — fine for a demo, not for millions of events.

The natural next step is exactly what the code is already shaped for:
move `raw_log` to a durable queue (so ingestion survives a process
restart even mid-request), move `processed_events`/`rejected_events` to
Postgres with a unique index on `idempotency_key` (replacing the in-app
`Map.has()` check with a real constraint, closing the last theoretical
race condition under concurrent retries), and materialize the aggregates
into pre-computed rollup tables updated incrementally instead of
recomputed per request. None of that changes `normalize.js`'s or
`aggregate.js`'s function signatures — only what's behind `store.js`.

## Trying the failure scenario in the UI

1. Open the app, use the "extra fields" preset (or write your own).
2. Check **"simulate DB write failure"** and click **Submit event**. You'll
   see it land in **Pending** — received, not yet committed.
3. Uncheck the box and click **Retry same event**. It commits, moves to
   **Processed**, and the aggregate totals update exactly once.
4. Click **Submit event** again with the same box state to see the
   `already_processed` response — the aggregate does not move.
