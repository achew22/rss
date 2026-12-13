import { MAX_BACKOFF_S } from "./fetcher.js";
import { pruneStatus, recordQueueStats } from "./status.js";
import { chunk, nowSeconds } from "./util.js";

const MAX_FEEDS_PER_TICK = 500;
// Hosting services such as FeedBurner serve many unrelated feeds from one host.
const MAX_PER_HOST_PER_TICK = 20;
const QUEUE_BATCH = 100; // Queues sendBatch limit
const SQL_IN_BATCH = 90; // D1 allows 100 bound parameters per statement

const RETENTION_S = 30 * 86400;
const ORPHAN_FEED_S = 30 * 86400;

/**
 * Claims feeds by pushing next_fetch_at forward by a failure-sized backoff
 * before they are enqueued. A successful fetch overwrites it with the real
 * next time; a lost message or crashed consumer leaves the feed backed off
 * instead of immediately due again.
 */
export async function claimAndEnqueue(env, feedIds, now = nowSeconds()) {
  let enqueued = 0;
  for (const ids of chunk(feedIds, SQL_IN_BATCH)) {
    const marks = ids.map(() => "?").join(",");
    await env.DB.prepare(
      `UPDATE feeds
          SET next_fetch_at = ?1 + MIN(interval_s * (1 << MIN(consecutive_failures + 1, 10)), ${MAX_BACKOFF_S})
        WHERE id IN (${marks})`,
    ).bind(now, ...ids).run();
    try {
      for (const batch of chunk(ids, QUEUE_BATCH)) {
        await env.FEED_QUEUE.sendBatch(batch.map((feedId) => ({ body: { feedId } })));
      }
      enqueued += ids.length;
      await recordQueueStats(env, { enqueued: ids.length }, now);
    } catch (err) {
      // Nothing will fetch these, so make them due again for the next tick.
      console.error("enqueue failed", err);
      await env.DB.prepare(`UPDATE feeds SET next_fetch_at = ? WHERE id IN (${marks})`).bind(now, ...ids).run();
    }
  }
  return enqueued;
}

/** Cron tick: enqueue the most overdue feeds that someone subscribes to. */
export async function enqueueDueFeeds(env, now = nowSeconds()) {
  const { results } = await env.DB.prepare(
    `SELECT f.id, f.host FROM feeds f
      WHERE f.disabled_at IS NULL AND f.next_fetch_at <= ?
        AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.feed_id = f.id)
      ORDER BY f.next_fetch_at
      LIMIT ?`,
  ).bind(now, MAX_FEEDS_PER_TICK).all();

  // Feeds over the per-host cap are left due and picked up on a later tick.
  const perHost = new Map();
  const picked = [];
  for (const feed of results) {
    const n = perHost.get(feed.host) ?? 0;
    if (n >= MAX_PER_HOST_PER_TICK) continue;
    perHost.set(feed.host, n + 1);
    picked.push(feed.id);
  }
  const enqueued = await claimAndEnqueue(env, picked, now);
  return { due: results.length, enqueued };
}

/** Daily cron: retention and cleanup. */
export async function runMaintenance(env, now = nowSeconds()) {
  // Articles still listed by their feed are kept, otherwise the next fetch
  // would re-insert them as new. Starred articles are kept forever.
  const expiredArticles = `last_seen_in_feed_at < ?
    AND NOT EXISTS (SELECT 1 FROM article_state st
                     WHERE st.article_id = articles.id AND st.starred_at IS NOT NULL)`;
  const orphanFeeds = `created_at < ?1 AND COALESCE(last_fetch_at, 0) < ?1
    AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.feed_id = feeds.id)
    AND NOT EXISTS (SELECT 1 FROM articles a JOIN article_state st ON st.article_id = a.id
                     WHERE a.feed_id = feeds.id AND st.starred_at IS NOT NULL)`;
  // Counted separately: a DELETE's change count includes cascaded rows.
  const results = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM articles WHERE ${expiredArticles}`).bind(now - RETENTION_S),
    env.DB.prepare(`DELETE FROM articles WHERE ${expiredArticles}`).bind(now - RETENTION_S),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM feeds WHERE ${orphanFeeds}`).bind(now - ORPHAN_FEED_S),
    env.DB.prepare(`DELETE FROM feeds WHERE ${orphanFeeds}`).bind(now - ORPHAN_FEED_S),
    env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(now - 2 * 86400),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
    ...pruneStatus(env, now),
  ]);
  return {
    articlesDeleted: results[0].results[0].n,
    feedsDeleted: results[2].results[0].n,
    rateLimitRowsDeleted: results[4].meta.changes,
  };
}
