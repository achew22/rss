-- All timestamps are unix seconds.

CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,              -- lowercased
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  invited_by INTEGER REFERENCES users(id),
  max_subscriptions INTEGER,               -- NULL = DEFAULT_MAX_SUBSCRIPTIONS
  created_at INTEGER NOT NULL,
  first_login_at INTEGER,                  -- NULL = invited, never logged in
  disabled_at INTEGER
);

-- Shared across users: one row and one fetch per distinct URL.
CREATE TABLE feeds (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,                -- normalized
  host TEXT NOT NULL,                      -- for per-host politeness limits
  title TEXT,
  site_url TEXT,
  etag TEXT,
  last_modified TEXT,
  body_hash TEXT,
  interval_s INTEGER NOT NULL DEFAULT 3600,
  next_fetch_at INTEGER NOT NULL,
  last_fetch_at INTEGER,
  last_success_at INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  disabled_at INTEGER
);
CREATE INDEX feeds_due ON feeds(next_fetch_at) WHERE disabled_at IS NULL;

CREATE TABLE articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,    -- monotonic: used as read watermark
  feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
  guid_hash TEXT NOT NULL,
  url TEXT,
  title TEXT,
  author TEXT,
  content_html TEXT,
  content_hash TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_in_feed_at INTEGER NOT NULL,
  UNIQUE (feed_id, guid_hash)
);
CREATE INDEX articles_timeline ON articles(feed_id, published_at DESC);
CREATE INDEX articles_retention ON articles(last_seen_in_feed_at);

CREATE TABLE subscriptions (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
  title_override TEXT,
  folder TEXT,
  read_through_id INTEGER NOT NULL DEFAULT 0,  -- articles.id <= this are read
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, feed_id)
);
CREATE INDEX subscriptions_feed ON subscriptions(feed_id);

CREATE TABLE article_state (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  read_at INTEGER,
  starred_at INTEGER,
  PRIMARY KEY (user_id, article_id)
);
CREATE INDEX article_state_starred ON article_state(article_id) WHERE starred_at IS NOT NULL;

-- Fixed-window counters for per-user rate limits.
CREATE TABLE rate_limits (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (user_id, action, window_start)
);
