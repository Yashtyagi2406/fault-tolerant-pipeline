/**
 * Idempotency key derivation.
 *
 * The assignment explicitly rules out relying on:
 *  - a guaranteed unique event ID (clients don't send one reliably)
 *  - timestamps (may not be reliable / may shift slightly on resend)
 *
 * Approach: derive a deterministic key from the *content* of the raw
 * request body (client id + payload, field order sorted) using SHA-256.
 * A byte-identical retry - which is what "client retries the request"
 * means in practice (same payload re-sent because it never got an ack) -
 * always produces the same key, before any normalization happens.
 *
 * This is intentionally computed on the RAW body, not the normalized
 * one: two different raw payloads that happen to normalize to the same
 * canonical event are legitimately different submissions and should not
 * be silently merged. Dedup should only collapse true retries.
 *
 * Trade-off (documented, not hidden): if a client legitimately sends the
 * exact same reading twice on purpose (e.g. two separate real events with
 * identical values in the same second), this approach would incorrectly
 * treat the second as a duplicate. Given the constraints in the brief
 * (no reliable ID, no reliable timestamp), this is judged an acceptable
 * false-positive rate for the scope of this exercise. A production
 * system would push clients to supply a client-generated request id
 * (e.g. UUID per attempt, stable across retries) and use that instead.
 */

const crypto = require("crypto");

function stableStringify(obj) {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(stableStringify).join(",")}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function deriveIdempotencyKey(rawBody) {
  const canonical = stableStringify(rawBody);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

module.exports = { deriveIdempotencyKey };
