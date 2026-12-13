import { BROKEN_AFTER_FAILURES } from "./subscriptions.js";
import { nowSeconds } from "./util.js";

/**
 * Records and reports what the crons and the queue consumers are doing, for
 * the admin System page. Recording never fails the work it describes.
 */

export const JOBS = {
  scheduler: { label: "Feed scheduler", every: "every 5 minutes", periodS: 300 },
  maintenance: { label: "Daily cleanup", every: "daily at 03:17 UTC", periodS: 86400 },
};

const STAT_COLUMNS = ["enqueued", "updated", "not_modified", "failed", "gone", "skipped", "retried", "dead_lettered", "new_articles", "fetch_ms"];
const KEEP_S = 7 * 86400;

/** Runs a cron job and records how it went. The job's own error is rethrown. */
export async function runJob(env, job, fn, now = nowSeconds()) {
  const started = Date.now();
  let ok = true;
  let detail;
  try {
    detail = await fn();
    return detail;
  } catch (err) {
    ok = false;
    detail = { error: String(err?.message ?? err).slice(0, 500) };
    throw err;
  } finally {
    try {
      await env.DB.prepare("INSERT INTO job_runs (job, started_at, duration_ms, ok, detail) VALUES (?, ?, ?, ?, ?)")
        .bind(job, now, Date.now() - started, ok ? 1 : 0, JSON.stringify(detail ?? null)).run();
    } catch (err) {
      console.error("could not record job run", err);
    }
  }
}

/** Adds to the current hour's queue counters, e.g. { updated: 1, fetch_ms: 420 }. */
export async function recordQueueStats(env, counts, now = nowSeconds()) {
  const entries = Object.entries(counts).filter(([k, v]) => STAT_COLUMNS.includes(k) && v);
  if (!entries.length) return;
  const columns = entries.map(([k]) => k);
  try {
    await env.DB.prepare(
      `INSERT INTO queue_stats (hour, ${columns.join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})
       ON CONFLICT (hour) DO UPDATE SET ${columns.map((c) => `${c} = ${c} + excluded.${c}`).join(", ")}`,
    ).bind(now - (now % 3600), ...entries.map(([, v]) => Math.round(v))).run();
  } catch (err) {
    console.error("could not record queue stats", err);
  }
}

export const pruneStatus = (env, now) => [
  env.DB.prepare("DELETE FROM job_runs WHERE started_at < ?").bind(now - KEEP_S),
  env.DB.prepare("DELETE FROM queue_stats WHERE hour < ?").bind(now - KEEP_S),
];

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

async function jobStatus(env, job, now) {
  const { results } = await env.DB.prepare(
    "SELECT started_at AS startedAt, duration_ms AS durationMs, ok, detail FROM job_runs WHERE job = ? ORDER BY id DESC LIMIT 12",
  ).bind(job).all();
  const runs = results.map((r) => ({ ...r, ok: Boolean(r.ok), detail: parse(r.detail) }));
  const last = runs[0] ?? null;
  const { periodS } = JOBS[job];
  // "late" allows one missed run plus slack before raising it.
  let state = "ok";
  if (!last) state = "never";
  else if (!last.ok) state = "failing";
  else if (now - last.startedAt > periodS * 2 + 120) state = "late";
  return { job, ...JOBS[job], state, last, runs };
}

/** Everything the System page shows. */
export async function systemStatus(env, now = nowSeconds()) {
  const hourStart = now - (now % 3600);
  const [hours, feeds] = await Promise.all([
    env.DB.prepare(
      `SELECT hour, enqueued, updated, not_modified AS notModified, failed, gone, skipped, retried,
              dead_lettered AS deadLettered, new_articles AS newArticles, fetch_ms AS fetchMs
         FROM queue_stats WHERE hour > ? ORDER BY hour DESC`,
    ).bind(hourStart - 24 * 3600).all(),
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(f.disabled_at IS NOT NULL) AS gone,
              SUM(f.disabled_at IS NULL AND f.consecutive_failures > 0
                  AND (f.last_success_at IS NULL OR f.consecutive_failures >= ${BROKEN_AFTER_FAILURES})) AS broken,
              SUM(f.disabled_at IS NULL AND f.consecutive_failures > 0
                  AND f.last_success_at IS NOT NULL AND f.consecutive_failures < ${BROKEN_AFTER_FAILURES}) AS failing,
              SUM(f.disabled_at IS NULL AND f.consecutive_failures = 0 AND f.last_success_at IS NULL) AS pending,
              SUM(f.disabled_at IS NULL AND f.next_fetch_at <= ?1) AS due,
              SUM(f.disabled_at IS NULL AND f.next_fetch_at <= ?1 - 900) AS overdue,
              MAX(f.last_fetch_at) AS lastFetchAt,
              MIN(CASE WHEN f.disabled_at IS NULL THEN f.next_fetch_at END) AS nextFetchAt
         FROM feeds f WHERE EXISTS (SELECT 1 FROM subscriptions s WHERE s.feed_id = f.id)`,
    ).bind(now).first(),
  ]);
  const rows = hours.results.map((h) => ({ ...h, processed: h.updated + h.notModified + h.failed + h.gone + h.skipped }));
  const sum = (key) => rows.reduce((n, h) => n + h[key], 0);
  // Messages sent but not yet seen by a consumer. An estimate: the counters
  // are per hour and a message can be counted in the hour after it was sent.
  const waiting = Math.max(0, sum("enqueued") - sum("processed") - sum("deadLettered"));

  let state = "ok";
  if (!rows.length) state = "never";
  // Feeds stay due only when the scheduler does not claim them; they stay
  // unprocessed when the consumers do not run.
  else if (feeds.overdue > 0 && now - (feeds.lastFetchAt ?? 0) > 1800) state = "stalled";
  else if (sum("deadLettered") > 0 || sum("retried") > 0) state = "errors";

  const feedCounts = Object.fromEntries(Object.entries(feeds).map(([k, v]) => [k, v ?? (k.endsWith("At") ? null : 0)]));
  return {
    now,
    jobs: [await jobStatus(env, "scheduler", now), await jobStatus(env, "maintenance", now)],
    queue: {
      state,
      waiting,
      last24h: Object.fromEntries(["enqueued", "processed", "updated", "notModified", "failed", "gone", "retried", "deadLettered", "newArticles"].map((k) => [k, sum(k)])),
      averageFetchMs: sum("processed") ? Math.round(sum("fetchMs") / sum("processed")) : null,
      hours: rows,
    },
    feeds: feedCounts,
  };
}
