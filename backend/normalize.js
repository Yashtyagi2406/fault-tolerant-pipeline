/**
 * Normalization Layer
 * -----------------------------------------------------------------------
 * Converts a raw, unreliable client event into the canonical internal
 * shape:
 *   {
 *     client_id: string,
 *     metric: string,
 *     amount: number,
 *     timestamp: string (ISO-8601, UTC)
 *   }
 *
 * Design decisions (see README for the "why"):
 *  - Lives as a pure, side-effect-free function so it can be unit tested
 *    and reused outside the HTTP layer (e.g. a batch/offline reprocessing
 *    job later).
 *  - Field-name matching is config-driven (FIELD_ALIASES) rather than
 *    hardcoded per client, so a new client sending "amt" instead of
 *    "amount" only requires a config change, not new code.
 *  - Never throws. Always returns { ok, data, errors }. Malformed input
 *    is a normal, expected case for this system, not an exceptional one.
 *  - Unknown/extra fields are preserved under `extra` instead of being
 *    dropped silently or breaking the parser - clients "may add extra
 *    fields without notice".
 */

// Alias tables - add a new client's field name here, no code changes needed.
const FIELD_ALIASES = {
  metric: ["metric", "metric_name", "type", "event_type"],
  amount: ["amount", "value", "amt", "qty", "quantity"],
  timestamp: ["timestamp", "ts", "time", "date", "created_at"],
};

function firstPresent(obj, keys) {
  for (const key of keys) {
    if (obj && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== null && obj[key] !== "") {
      return { key, value: obj[key] };
    }
  }
  return null;
}

/** Coerce a value that should be numeric ("1200", " 1200 ", 1200) into a number. */
function coerceAmount(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const cleaned = raw.replace(/,/g, "").trim();
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** Parse a handful of common date shapes into an ISO-8601 UTC string. */
function coerceTimestamp(raw) {
  if (raw === undefined || raw === null || raw === "") return null;

  // Already a valid ISO-ish string or epoch millis
  if (typeof raw === "number") {
    const d = new Date(raw > 1e12 ? raw : raw * 1000); // seconds vs ms
    if (!isNaN(d.getTime())) return d.toISOString();
    return null;
  }

  if (typeof raw === "string") {
    let s = raw.trim();

    // Normalize "2024/01/01" -> "2024-01-01"
    s = s.replace(/^(\d{4})\/(\d{2})\/(\d{2})/, "$1-$2-$3");

    const d = new Date(s);
    if (!isNaN(d.getTime())) return d.toISOString();
  }

  return null;
}

/**
 * @param {object} rawEvent - the full raw envelope, e.g. { source, payload }
 * @returns {{ ok: boolean, data: object|null, errors: string[] }}
 */
function normalizeEvent(rawEvent) {
  const errors = [];

  if (!rawEvent || typeof rawEvent !== "object") {
    return { ok: false, data: null, errors: ["event body must be a JSON object"] };
  }

  const clientId = rawEvent.source || rawEvent.client_id || rawEvent.client || null;
  if (!clientId) errors.push("missing client identifier (expected `source`)");

  const payload = rawEvent.payload && typeof rawEvent.payload === "object" ? rawEvent.payload : rawEvent;

  const metricMatch = firstPresent(payload, FIELD_ALIASES.metric);
  const amountMatch = firstPresent(payload, FIELD_ALIASES.amount);
  const timestampMatch = firstPresent(payload, FIELD_ALIASES.timestamp);

  const metric = metricMatch ? String(metricMatch.value) : null;
  if (!metric) errors.push("missing metric name");

  const amount = amountMatch ? coerceAmount(amountMatch.value) : null;
  if (amountMatch && amount === null) errors.push(`amount "${amountMatch.value}" is not numeric`);
  if (!amountMatch) errors.push("missing amount");

  const timestamp = timestampMatch ? coerceTimestamp(timestampMatch.value) : null;
  if (timestampMatch && timestamp === null) errors.push(`timestamp "${timestampMatch.value}" could not be parsed`);
  if (!timestampMatch) errors.push("missing timestamp");

  // Anything not recognized is preserved, not discarded.
  const recognizedKeys = new Set([
    ...FIELD_ALIASES.metric,
    ...FIELD_ALIASES.amount,
    ...FIELD_ALIASES.timestamp,
  ]);
  const extra = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!recognizedKeys.has(k)) extra[k] = v;
  }

  if (errors.length > 0) {
    return { ok: false, data: null, errors };
  }

  return {
    ok: true,
    errors: [],
    data: {
      client_id: String(clientId),
      metric,
      amount,
      timestamp,
      ...(Object.keys(extra).length ? { extra } : {}),
    },
  };
}

module.exports = { normalizeEvent, coerceAmount, coerceTimestamp };
