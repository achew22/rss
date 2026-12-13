import { unreadCounts } from "./articles.js";
import { DEFAULT_INTERVAL_S } from "./fetcher.js";
import { consumeRateLimit, maxSubscriptions, REFRESH_COOLDOWN_S } from "./quota.js";
import { claimAndEnqueue } from "./scheduler.js";
import { normalizeFeedUrl } from "./url.js";
import { HttpError, nowSeconds } from "./util.js";

// A new subscriber to a feed with history starts with this many unread.
const INITIAL_UNREAD = 10;

const SUBSCRIPTION_COLUMNS = `
  f.id AS feedId, f.url, COALESCE(s.title_override, f.title, f.url) AS title, f.site_url AS siteUrl,
  s.folder, s.created_at AS subscribedAt, f.last_success_at AS lastSuccessAt,
  f.last_fetch_at AS lastFetchAt, f.next_fetch_at AS nextFetchAt, f.last_status AS lastStatus,
  f.consecutive_failures AS consecutiveFailures,
  f.last_error AS lastError, f.disabled_at IS NOT NULL AS disabled`;

/** Failed fetches in a row after which a feed that used to work counts as broken. */
export const BROKEN_AFTER_FAILURES = 3;

/**
 * One word for the feed's health:
 *   ok      - the last fetch worked
 *   pending - no fetch has finished yet
 *   failing - the last fetch failed, but the feed worked recently
 *   broken  - it has never worked, or has failed several times in a row
 *   gone    - the server said the feed was removed (410); it is no longer checked
 */
export function feedStatus(row) {
  if (row.disabled) return "gone";
  if (row.consecutiveFailures > 0) {
    return row.lastSuccessAt == null || row.consecutiveFailures >= BROKEN_AFTER_FAILURES ? "broken" : "failing";
  }
  return row.lastSuccessAt == null ? "pending" : "ok";
}

const present = (row) => {
  const disabled = Boolean(row.disabled);
  return { ...row, disabled, status: feedStatus({ ...row, disabled }) };
};

export async function listSubscriptions(env, user) {
  const { results } = await env.DB.prepare(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions s JOIN feeds f ON f.id = s.feed_id
      WHERE s.user_id = ? ORDER BY title COLLATE NOCASE`,
  ).bind(user.id).all();
  const unread = await unreadCounts(env, user);
  return results.map((r) => ({ ...present(r), unread: unread.get(r.feedId) ?? 0 }));
}

async function getSubscription(env, user, feedId) {
  const row = await env.DB.prepare(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions s JOIN feeds f ON f.id = s.feed_id
      WHERE s.user_id = ? AND s.feed_id = ?`,
  ).bind(user.id, feedId).first();
  return row ? present(row) : null;
}

export async function subscribe(env, user, inputUrl, now = nowSeconds()) {
  const { url, host } = normalizeFeedUrl(inputUrl, { allowPrivate: env.ALLOW_PRIVATE_HOSTS === "true" });

  const existing = await env.DB.prepare(
    "SELECT f.id FROM feeds f JOIN subscriptions s ON s.feed_id = f.id WHERE f.url = ? AND s.user_id = ?",
  ).bind(url, user.id).first();
  if (existing) return { created: false, subscription: await getSubscription(env, user, existing.id) };

  const max = maxSubscriptions(env, user);
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = ?").bind(user.id).first();
  if (n >= max) throw quotaExceeded(max);
  await consumeRateLimit(env, user.id, "subscribe", now);

  const feed = await env.DB.prepare(
    `INSERT INTO feeds (url, host, interval_s, next_fetch_at, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (url) DO UPDATE SET url = url
     RETURNING id, next_fetch_at`,
  ).bind(url, host, DEFAULT_INTERVAL_S, now, now).first();

  // The count is re-checked inside the insert so that concurrent requests
  // cannot take a user past their limit.
  const inserted = await env.DB.prepare(
    `INSERT INTO subscriptions (user_id, feed_id, read_through_id, created_at)
     SELECT ?1, ?2,
            COALESCE((SELECT id FROM articles WHERE feed_id = ?2 ORDER BY id DESC LIMIT 1 OFFSET ${INITIAL_UNREAD}), 0),
            ?3
      WHERE (SELECT COUNT(*) FROM subscriptions WHERE user_id = ?1) < ?4
     ON CONFLICT DO NOTHING`,
  ).bind(user.id, feed.id, now, max).run();
  const subscription = await getSubscription(env, user, feed.id);
  if (!subscription) throw quotaExceeded(max);

  // A feed that is already claimed has next_fetch_at in the future.
  if (inserted.meta.changes && feed.next_fetch_at <= now) await claimAndEnqueue(env, [feed.id], now);
  return { created: inserted.meta.changes > 0, subscription };
}

const quotaExceeded = (max) =>
  new HttpError(403, "subscription_quota_exceeded", `Subscription limit of ${max} reached`, { limit: max });

export async function unsubscribe(env, user, feedId) {
  // Article state for the feed goes too; the shared feed and its articles stay.
  const [sub] = await env.DB.batch([
    env.DB.prepare("DELETE FROM subscriptions WHERE user_id = ? AND feed_id = ?").bind(user.id, feedId),
    env.DB.prepare(
      `DELETE FROM article_state WHERE user_id = ? AND starred_at IS NULL
          AND article_id IN (SELECT id FROM articles WHERE feed_id = ?)`,
    ).bind(user.id, feedId),
  ]);
  if (!sub.meta.changes) throw new HttpError(404, "not_found", "Not subscribed to this feed");
}

const MAX_FOLDER_CHARS = 100;

/** Changes a subscription's folder. An empty name or null removes it from its folder. */
export async function updateSubscription(env, user, feedId, body) {
  if (body.folder === undefined) throw new HttpError(400, "invalid_request", "Nothing to update");
  if (body.folder !== null && typeof body.folder !== "string") {
    throw new HttpError(400, "invalid_request", "folder must be a string or null");
  }
  const folder = body.folder?.replace(/\s+/g, " ").trim() || null;
  if (folder && folder.length > MAX_FOLDER_CHARS) {
    throw new HttpError(400, "invalid_request", `folder must be at most ${MAX_FOLDER_CHARS} characters`);
  }
  const result = await env.DB.prepare("UPDATE subscriptions SET folder = ? WHERE user_id = ? AND feed_id = ?")
    .bind(folder, user.id, feedId).run();
  if (!result.meta.changes) throw new HttpError(404, "not_found", "Not subscribed to this feed");
  return getSubscription(env, user, feedId);
}

/**
 * On-demand refresh. The feed is shared, so the cooldown applies across all
 * of its subscribers; the hourly limit applies to the requesting user.
 */
export async function requestRefresh(env, user, feedId, now = nowSeconds()) {
  const feed = await env.DB.prepare(
    `SELECT f.id, f.last_fetch_at, f.next_fetch_at, f.disabled_at FROM feeds f
       JOIN subscriptions s ON s.feed_id = f.id WHERE s.user_id = ? AND f.id = ?`,
  ).bind(user.id, feedId).first();
  if (!feed) throw new HttpError(404, "not_found", "Not subscribed to this feed");

  const readyAt = (feed.last_fetch_at ?? 0) + REFRESH_COOLDOWN_S;
  if (readyAt > now) return { queued: false, reason: "recently_fetched", retryAfter: readyAt - now };

  await consumeRateLimit(env, user.id, "refresh", now);
  // last_fetch_at is stamped now so that a second request inside the
  // cooldown is refused even before the queued fetch has run.
  // Asking for a refresh also puts a feed the server reported as gone (410)
  // back into rotation; if it is still gone, the fetch disables it again.
  await env.DB.prepare("UPDATE feeds SET last_fetch_at = ?, disabled_at = NULL WHERE id = ?").bind(now, feed.id).run();
  const enqueued = await claimAndEnqueue(env, [feed.id], now);
  return enqueued ? { queued: true } : { queued: false, reason: "queue_unavailable" };
}
