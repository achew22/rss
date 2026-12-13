import { HttpError, nowSeconds } from "./util.js";

export const LIMITS = {
  // New subscriptions per user per hour. Each can add a feed to the fetch load.
  subscribe: { limit: 30, windowS: 3600 },
  // OPML imports per user per hour. An import adds many feeds at once and is
  // bounded by the subscription limit, not by the subscribe rate.
  import: { limit: 5, windowS: 3600 },
  // Manual refreshes per user per hour.
  refresh: { limit: 20, windowS: 3600 },
};
// A feed is fetched on demand at most this often, across all subscribers.
export const REFRESH_COOLDOWN_S = 300;
const FALLBACK_MAX_SUBSCRIPTIONS = 200;

export function maxSubscriptions(env, user) {
  if (user.max_subscriptions != null) return user.max_subscriptions;
  const configured = Number(env.DEFAULT_MAX_SUBSCRIPTIONS);
  return Number.isInteger(configured) && configured >= 0 ? configured : FALLBACK_MAX_SUBSCRIPTIONS;
}

/** Counts one use of `action` and throws 429 once the window's limit is passed. */
export async function consumeRateLimit(env, userId, action, now = nowSeconds()) {
  const { limit, windowS } = LIMITS[action];
  const windowStart = now - (now % windowS);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (user_id, action, window_start, count) VALUES (?, ?, ?, 1)
     ON CONFLICT (user_id, action, window_start) DO UPDATE SET count = count + 1
     RETURNING count`,
  ).bind(userId, action, windowStart).first();
  if (row.count > limit) {
    const retryAfter = windowStart + windowS - now;
    throw new HttpError(429, "rate_limited", `Too many ${action} requests; try again later`, { retryAfter });
  }
}

export async function quotaUsage(env, user, now = nowSeconds()) {
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = ?").bind(user.id).first();
  const usage = { subscriptions: { used: n, limit: maxSubscriptions(env, user) } };
  for (const [action, { limit, windowS }] of Object.entries(LIMITS)) {
    const row = await env.DB.prepare(
      "SELECT count FROM rate_limits WHERE user_id = ? AND action = ? AND window_start = ?",
    ).bind(user.id, action, now - (now % windowS)).first();
    usage[`${action}PerHour`] = { used: Math.min(row?.count ?? 0, limit), limit };
  }
  return usage;
}
