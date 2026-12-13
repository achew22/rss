-- What the admin System page shows: one row per cron run, and per-hour
-- counters of what the queue consumers did.
CREATE TABLE job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job TEXT NOT NULL,              -- 'scheduler' or 'maintenance'
  started_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  detail TEXT                     -- JSON result, or the error message
);
CREATE INDEX job_runs_job ON job_runs (job, started_at);

CREATE TABLE queue_stats (
  hour INTEGER PRIMARY KEY,       -- start of the hour, Unix seconds
  enqueued INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  not_modified INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  gone INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  retried INTEGER NOT NULL DEFAULT 0,
  dead_lettered INTEGER NOT NULL DEFAULT 0,
  new_articles INTEGER NOT NULL DEFAULT 0,
  fetch_ms INTEGER NOT NULL DEFAULT 0
);
