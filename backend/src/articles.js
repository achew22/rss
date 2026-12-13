import { HttpError, nowSeconds } from "./util.js";

const PAGE_SIZE = 50;

// An article is read when it is at or below the subscription's watermark or
// was marked read individually, unless it was explicitly marked unread.
const IS_READ = `(st.unread_at IS NULL AND (a.id <= COALESCE(s.read_through_id, 0) OR st.read_at IS NOT NULL))`;

const LIST_COLUMNS = `
  a.id, a.feed_id AS feedId, COALESCE(s.title_override, f.title, f.url) AS feedTitle,
  a.title, a.url, a.author, a.published_at AS publishedAt,
  ${IS_READ} AS read, st.starred_at IS NOT NULL AS starred`;

const shape = (row) => ({ ...row, read: Boolean(row.read), starred: Boolean(row.starred) });

function parseCursor(cursor) {
  if (cursor == null) return null;
  const m = /^(\d+):(\d+)$/.exec(cursor);
  if (!m) throw new HttpError(400, "invalid_request", "Invalid cursor");
  return [Number(m[1]), Number(m[2])];
}

/**
 * Timeline for one user, newest first. Covers the user's subscriptions, or
 * with `starred` everything they starred, including feeds they have since
 * left. Article bodies are not included; see getArticle.
 */
export async function listArticles(env, user, { feedId = null, folder = null, unreadOnly = false, starred = false, cursor = null } = {}) {
  const from = starred
    ? `article_state st
       JOIN articles a ON a.id = st.article_id
       JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN subscriptions s ON s.user_id = st.user_id AND s.feed_id = a.feed_id`
    : `subscriptions s
       JOIN articles a ON a.feed_id = s.feed_id
       JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN article_state st ON st.user_id = s.user_id AND st.article_id = a.id`;
  const where = [starred ? "st.user_id = ? AND st.starred_at IS NOT NULL" : "s.user_id = ?"];
  const args = [user.id];
  if (feedId != null) {
    where.push("a.feed_id = ?");
    args.push(feedId);
  }
  if (folder != null) {
    where.push("s.folder = ?");
    args.push(folder);
  }
  if (unreadOnly) where.push(`NOT ${IS_READ}`);
  const after = parseCursor(cursor);
  if (after) {
    where.push("(a.published_at < ? OR (a.published_at = ? AND a.id < ?))");
    args.push(after[0], after[0], after[1]);
  }

  const { results } = await env.DB.prepare(
    `SELECT ${LIST_COLUMNS} FROM ${from} WHERE ${where.join(" AND ")}
      ORDER BY a.published_at DESC, a.id DESC LIMIT ?`,
  ).bind(...args, PAGE_SIZE + 1).all();
  const page = results.slice(0, PAGE_SIZE).map(shape);
  const last = page.at(-1);
  return { articles: page, nextCursor: results.length > PAGE_SIZE ? `${last.publishedAt}:${last.id}` : null };
}

/** The article row if this user may see it: subscribed to its feed, or starred it. */
async function visibleArticle(env, user, articleId, columns, { requireVisible = true } = {}) {
  return env.DB.prepare(
    `SELECT ${columns} FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       LEFT JOIN subscriptions s ON s.user_id = ?1 AND s.feed_id = a.feed_id
       LEFT JOIN article_state st ON st.user_id = ?1 AND st.article_id = a.id
      WHERE a.id = ?2 AND (?3 = 0 OR s.user_id IS NOT NULL OR st.starred_at IS NOT NULL)`,
  ).bind(user.id, articleId, requireVisible ? 1 : 0).first();
}

/**
 * One article with its body. contentHtml is the feed's HTML exactly as
 * fetched: it is untrusted and the client must sanitize it before rendering.
 */
export async function getArticle(env, user, articleId) {
  const row = await visibleArticle(env, user, articleId, `${LIST_COLUMNS}, a.content_html AS contentHtml`);
  if (!row) throw new HttpError(404, "not_found", "No such article");
  return shape(row);
}

export const MAX_BODIES_PER_REQUEST = 10;
// A response stops growing once it holds this much HTML; the ids left out
// are simply asked for again.
const MAX_BODIES_CHARS = 1_000_000;

/**
 * Bodies of several articles in one request, for reading ahead. Returns the
 * ones this user may see, in no particular order. contentHtml is untrusted.
 */
export async function getArticleBodies(env, user, articleIds) {
  const ids = [...new Set(articleIds)].slice(0, MAX_BODIES_PER_REQUEST);
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.content_html AS contentHtml FROM articles a
       LEFT JOIN subscriptions s ON s.user_id = ?1 AND s.feed_id = a.feed_id
       LEFT JOIN article_state st ON st.user_id = ?1 AND st.article_id = a.id
      WHERE a.id IN (${ids.map((_, i) => `?${i + 2}`).join(", ")})
        AND (s.user_id IS NOT NULL OR st.starred_at IS NOT NULL)`,
  ).bind(user.id, ...ids).all();
  const out = [];
  let chars = 0;
  for (const row of results) {
    chars += row.contentHtml?.length ?? 0;
    if (out.length && chars > MAX_BODIES_CHARS) break;
    out.push(row);
  }
  return out;
}

export async function setArticleState(env, user, articleId, body, now = nowSeconds()) {
  for (const key of ["read", "starred"]) {
    if (body[key] !== undefined && typeof body[key] !== "boolean") {
      throw new HttpError(400, "invalid_request", `${key} must be a boolean`);
    }
  }
  if (body.read === undefined && body.starred === undefined) {
    throw new HttpError(400, "invalid_request", "Nothing to update");
  }
  if (!(await visibleArticle(env, user, articleId, "a.id"))) throw new HttpError(404, "not_found", "No such article");

  const statements = [
    env.DB.prepare("INSERT INTO article_state (user_id, article_id) VALUES (?, ?) ON CONFLICT DO NOTHING").bind(user.id, articleId),
  ];
  if (body.read !== undefined) {
    statements.push(
      env.DB.prepare("UPDATE article_state SET read_at = ?, unread_at = ? WHERE user_id = ? AND article_id = ?")
        .bind(body.read ? now : null, body.read ? null : now, user.id, articleId),
    );
  }
  if (body.starred !== undefined) {
    statements.push(
      env.DB.prepare("UPDATE article_state SET starred_at = ? WHERE user_id = ? AND article_id = ?")
        .bind(body.starred ? now : null, user.id, articleId),
    );
  }
  await env.DB.batch(statements);
  // Unstarring an article from a feed the user has left makes it invisible
  // to them, so the result is read without the visibility condition.
  return shape(await visibleArticle(env, user, articleId, LIST_COLUMNS, { requireVisible: false }));
}

/**
 * Marks a feed read up to `throughId`, the newest article the client has
 * shown, so that articles fetched since the page loaded stay unread. One
 * row is updated however many articles there are.
 */
export async function markFeedRead(env, user, feedId, throughId) {
  if (throughId !== undefined && (!Number.isInteger(throughId) || throughId < 0)) {
    throw new HttpError(400, "invalid_request", "throughId must be a non-negative integer");
  }
  const sub = await env.DB.prepare("SELECT read_through_id FROM subscriptions WHERE user_id = ? AND feed_id = ?")
    .bind(user.id, feedId).first();
  if (!sub) throw new HttpError(404, "not_found", "Not subscribed to this feed");
  const max = await env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM articles WHERE feed_id = ?").bind(feedId).first();
  const through = Math.max(sub.read_through_id, Math.min(throughId ?? max.id, max.id));
  await env.DB.batch([
    env.DB.prepare("UPDATE subscriptions SET read_through_id = ? WHERE user_id = ? AND feed_id = ?").bind(through, user.id, feedId),
    // Per-article read marks and unread overrides below the watermark are now redundant.
    env.DB.prepare(
      `UPDATE article_state SET read_at = NULL, unread_at = NULL
        WHERE user_id = ? AND article_id IN (SELECT id FROM articles WHERE feed_id = ? AND id <= ?)`,
    ).bind(user.id, feedId, through),
    env.DB.prepare(
      "DELETE FROM article_state WHERE user_id = ? AND read_at IS NULL AND unread_at IS NULL AND starred_at IS NULL",
    ).bind(user.id),
  ]);
  return { readThroughId: through };
}

/** Unread article count per subscribed feed. */
export async function unreadCounts(env, user) {
  const { results } = await env.DB.prepare(
    `SELECT s.feed_id AS feedId, COUNT(*) AS unread FROM subscriptions s
       JOIN articles a ON a.feed_id = s.feed_id
       LEFT JOIN article_state st ON st.user_id = s.user_id AND st.article_id = a.id
      WHERE s.user_id = ? AND NOT ${IS_READ} GROUP BY s.feed_id`,
  ).bind(user.id).all();
  return new Map(results.map((r) => [r.feedId, r.unread]));
}
