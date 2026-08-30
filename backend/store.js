/**
 * Storage layer.
 *
 * Kept as a small in-memory store (per the "don't over-engineer
 * infrastructure" constraint - no real DB/Docker needed to demonstrate
 * the design). The shape is deliberately DB-like (three separate
 * tables + a unique-index check before write) so that swapping this
 * for Postgres later is a mechanical change, not a redesign:
 *
 *   raw_log          -> append-only, insert-or-ignore on idempotency_key
 *   processed_events  -> committed, aggregation-ready. unique on idempotency_key
 *   rejected_events   -> failed validation. unique on idempotency_key
 *
 * In a real DB, `processed_events.idempotency_key` would carry a UNIQUE
 * constraint and the commit step would be
 * `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING`, run inside the
 * same transaction as any downstream side effects. That constraint is
 * the actual source of truth for "no double counting" - the in-app
 * Map.has() check below is doing the same job for this exercise.
 */

class Store {
  constructor() {
    this.rawLog = new Map(); // idempotency_key -> raw event envelope
    this.processedEvents = new Map(); // idempotency_key -> canonical event
    this.rejectedEvents = new Map(); // idempotency_key -> { errors, rawEvent }
    this.processedOrder = []; // idempotency_key insertion order, for listing
    this.rejectedOrder = [];
  }

  /** Step 1: always persist the raw request first. Never rejected, never lost. */
  appendRaw(idempotencyKey, rawBody) {
    if (!this.rawLog.has(idempotencyKey)) {
      this.rawLog.set(idempotencyKey, { rawBody, receivedAt: new Date().toISOString() });
    }
  }

  isAlreadyProcessed(idempotencyKey) {
    return this.processedEvents.has(idempotencyKey);
  }

  isAlreadyRejected(idempotencyKey) {
    return this.rejectedEvents.has(idempotencyKey);
  }

  getProcessed(idempotencyKey) {
    return this.processedEvents.get(idempotencyKey);
  }

  getRejected(idempotencyKey) {
    return this.rejectedEvents.get(idempotencyKey);
  }

  /**
   * Commit a normalized event. `simulateFailure` models a DB write that
   * throws AFTER validation succeeded but BEFORE the row is durably
   * committed - the exact scenario in the assignment's failure walkthrough.
   * On failure, nothing is written to processedEvents, so a retry is safe.
   */
  commitProcessed(idempotencyKey, canonicalEvent, { simulateFailure = false } = {}) {
    if (this.processedEvents.has(idempotencyKey)) {
      // Already committed by a previous attempt - idempotent no-op.
      return this.processedEvents.get(idempotencyKey);
    }

    if (simulateFailure) {
      const err = new Error("Simulated database write failure");
      err.code = "SIMULATED_DB_FAILURE";
      throw err;
    }

    const record = {
      idempotency_key: idempotencyKey,
      ...canonicalEvent,
      committed_at: new Date().toISOString(),
    };
    this.processedEvents.set(idempotencyKey, record);
    this.processedOrder.push(idempotencyKey);
    return record;
  }

  commitRejected(idempotencyKey, rawBody, errors) {
    if (this.rejectedEvents.has(idempotencyKey)) {
      return this.rejectedEvents.get(idempotencyKey);
    }
    const record = {
      idempotency_key: idempotencyKey,
      raw: rawBody,
      errors,
      rejected_at: new Date().toISOString(),
    };
    this.rejectedEvents.set(idempotencyKey, record);
    this.rejectedOrder.push(idempotencyKey);
    return record;
  }

  listProcessed() {
    return this.processedOrder.map((k) => this.processedEvents.get(k));
  }

  listRejected() {
    return this.rejectedOrder.map((k) => this.rejectedEvents.get(k));
  }

  /** Raw entries that were received but never made it into processed or rejected -
   *  i.e. currently "in flight" / awaiting a successful retry. Useful for the UI
   *  and for a real system's reconciliation job. */
  listPending() {
    const pending = [];
    for (const [key, entry] of this.rawLog.entries()) {
      if (!this.processedEvents.has(key) && !this.rejectedEvents.has(key)) {
        pending.push({ idempotency_key: key, ...entry });
      }
    }
    return pending;
  }

  reset() {
    this.rawLog.clear();
    this.processedEvents.clear();
    this.rejectedEvents.clear();
    this.processedOrder = [];
    this.rejectedOrder = [];
  }
}

module.exports = { Store };
