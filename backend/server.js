const express = require("express");
const cors = require("cors");
const path = require("path");

const { normalizeEvent } = require("./normalize");
const { deriveIdempotencyKey } = require("./idempotency");
const { Store } = require("./store");
const { aggregate } = require("./aggregate");

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "..", "frontend")));

const store = new Store();

/**
 * POST /api/events
 * body: { source, payload, __simulateFailure? }
 *
 * Flow (see README "How does your system prevent double counting?" /
 * "What happens if the database fails mid-request?" for the reasoning):
 *   1. Derive idempotency key from the raw body content.
 *   2. Persist raw event unconditionally (cheap, always succeeds) - so a
 *      failure downstream never loses the client's data.
 *   3. If this key was already committed OR already rejected, return the
 *      cached outcome. This is what makes retries safe: reprocessing
 *      never happens for a key we've already resolved.
 *   4. Normalize. On failure, commit to rejected_events (also dedup'd)
 *      and return 422.
 *   5. Attempt to commit to processed_events. This is the step that can
 *      be told to simulate a DB failure. On failure, the raw event stays
 *      in raw_log only (visible as "pending") and we return 500 - the
 *      client is expected to retry the exact same request, which will
 *      re-enter this flow at step 3/4 and safely complete at step 5.
 */
app.post("/api/events", (req, res) => {
  const { __simulateFailure, ...rawBody } = req.body || {};
  const idempotencyKey = deriveIdempotencyKey(rawBody);

  store.appendRaw(idempotencyKey, rawBody);

  if (store.isAlreadyProcessed(idempotencyKey)) {
    return res.status(200).json({
      status: "already_processed",
      idempotency_key: idempotencyKey,
      event: store.getProcessed(idempotencyKey),
    });
  }
  if (store.isAlreadyRejected(idempotencyKey)) {
    const rej = store.getRejected(idempotencyKey);
    return res.status(422).json({
      status: "already_rejected",
      idempotency_key: idempotencyKey,
      errors: rej.errors,
    });
  }

  const result = normalizeEvent(rawBody);

  if (!result.ok) {
    const rej = store.commitRejected(idempotencyKey, rawBody, result.errors);
    return res.status(422).json({ status: "rejected", idempotency_key: idempotencyKey, errors: rej.errors });
  }

  try {
    const record = store.commitProcessed(idempotencyKey, result.data, {
      simulateFailure: Boolean(__simulateFailure),
    });
    return res.status(201).json({ status: "processed", idempotency_key: idempotencyKey, event: record });
  } catch (err) {
    // Raw event is already safely persisted (step 2). Nothing was double-written.
    // The client should retry with the identical payload.
    return res.status(500).json({
      status: "db_write_failed",
      idempotency_key: idempotencyKey,
      message: err.message,
      retryable: true,
    });
  }
});

app.get("/api/events/processed", (req, res) => {
  res.json(store.listProcessed());
});

app.get("/api/events/rejected", (req, res) => {
  res.json(store.listRejected());
});

app.get("/api/events/pending", (req, res) => {
  res.json(store.listPending());
});

app.get("/api/aggregate", (req, res) => {
  const { client_id, metric, from, to } = req.query;
  res.json(aggregate(store.listProcessed(), { client_id, metric, from, to }));
});

app.post("/api/reset", (req, res) => {
  store.reset();
  res.json({ status: "reset" });
});

app.listen(PORT, () => {
  console.log(`Fault-tolerant pipeline listening on http://localhost:${PORT}`);
});
