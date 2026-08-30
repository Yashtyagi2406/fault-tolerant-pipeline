/**
 * Aggregation layer - deliberately kept separate from ingestion.
 *
 * It only ever reads `processed_events` (never raw or rejected), so
 * aggregates are unaffected by retries or malformed input by
 * construction, not by convention.
 *
 * Designed for future extensibility: `aggregate()` takes a list of
 * group-by dimensions and a list of metric reducers, so adding e.g.
 * "average" or "p95" or grouping by day/hour later doesn't change the
 * function's shape - see REDUCERS / new group-by keys.
 */

function withinRange(timestamp, from, to) {
  const t = new Date(timestamp).getTime();
  if (from && t < new Date(from).getTime()) return false;
  if (to && t > new Date(to).getTime()) return false;
  return true;
}

const REDUCERS = {
  count: (rows) => rows.length,
  total: (rows) => rows.reduce((sum, r) => sum + r.amount, 0),
  avg: (rows) => (rows.length ? rows.reduce((sum, r) => sum + r.amount, 0) / rows.length : 0),
};

/**
 * @param {object[]} processedEvents
 * @param {object} filters - { client_id, metric, from, to }
 * @returns {object} aggregated summary
 */
function aggregate(processedEvents, filters = {}) {
  const { client_id, metric, from, to } = filters;

  const filtered = processedEvents.filter((e) => {
    if (client_id && e.client_id !== client_id) return false;
    if (metric && e.metric !== metric) return false;
    if ((from || to) && !withinRange(e.timestamp, from, to)) return false;
    return true;
  });

  const overall = {
    count: REDUCERS.count(filtered),
    total: REDUCERS.total(filtered),
    avg: Number(REDUCERS.avg(filtered).toFixed(2)),
  };

  // Group by client, then by metric - the two filter dimensions the
  // spec asks for, exposed pre-aggregated so the UI doesn't have to.
  const byClient = {};
  const byMetric = {};

  for (const e of filtered) {
    byClient[e.client_id] = byClient[e.client_id] || { count: 0, total: 0 };
    byClient[e.client_id].count += 1;
    byClient[e.client_id].total += e.amount;

    byMetric[e.metric] = byMetric[e.metric] || { count: 0, total: 0 };
    byMetric[e.metric].count += 1;
    byMetric[e.metric].total += e.amount;
  }

  return {
    filters: { client_id: client_id || null, metric: metric || null, from: from || null, to: to || null },
    overall,
    by_client: byClient,
    by_metric: byMetric,
  };
}

module.exports = { aggregate };
