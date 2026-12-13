import { env } from "cloudflare:test";

export const NOW = 1_800_000_000;

export function fakeQueue({ fail = false } = {}) {
  const sent = [];
  return {
    sent,
    async sendBatch(messages) {
      if (fail) throw new Error("queue down");
      sent.push(...messages.map((m) => m.body));
    },
  };
}

/** env with a recording queue and a fixed dev user. */
export function testEnv(overrides = {}) {
  return { ...env, FEED_QUEUE: fakeQueue(), ...overrides };
}

export async function makeUser(email = "a@example.com", fields = {}) {
  const { role = "member", max_subscriptions = null, disabled_at = null } = fields;
  return env.DB.prepare(
    "INSERT INTO users (email, role, max_subscriptions, created_at, disabled_at) VALUES (?, ?, ?, ?, ?) RETURNING *",
  ).bind(email, role, max_subscriptions, NOW, disabled_at).first();
}

export async function makeFeed(url = "https://example.com/feed.xml", fields = {}) {
  const f = { interval_s: 3600, next_fetch_at: NOW, consecutive_failures: 0, created_at: NOW, ...fields };
  return env.DB.prepare(
    `INSERT INTO feeds (url, host, interval_s, next_fetch_at, consecutive_failures, created_at, last_fetch_at, last_success_at, etag, last_modified)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  ).bind(url, new URL(url).host, f.interval_s, f.next_fetch_at, f.consecutive_failures, f.created_at,
         f.last_fetch_at ?? null, f.last_success_at ?? null, f.etag ?? null, f.last_modified ?? null).first();
}

export const subscribeRow = (userId, feedId) =>
  env.DB.prepare("INSERT INTO subscriptions (user_id, feed_id, created_at) VALUES (?, ?, ?)").bind(userId, feedId, NOW).run();

export const getFeed = (id) => env.DB.prepare("SELECT * FROM feeds WHERE id = ?").bind(id).first();

export const getArticles = async (feedId) =>
  (await env.DB.prepare("SELECT * FROM articles WHERE feed_id = ? ORDER BY id").bind(feedId).all()).results;

/** fetch stand-in: routes maps URL -> Response | (request init) => Response. Records calls. */
export function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? {} });
    const route = routes[url];
    if (!route) throw new Error(`connect ECONNREFUSED ${url}`);
    return typeof route === "function" ? route(init) : route.clone();
  };
  impl.calls = calls;
  return impl;
}

export const rss = (items, extra = "") => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>Example Blog</title><link>https://example.com/</link>${extra}
${items.map((i) => `<item><title>${i.title}</title><link>${i.link}</link><guid>${i.guid ?? i.link}</guid>
<pubDate>${i.date ?? "Mon, 01 Jan 2024 00:00:00 GMT"}</pubDate><description>${i.body ?? "body"}</description></item>`).join("\n")}
</channel></rss>`;

export const xmlResponse = (body, headers = {}, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "application/rss+xml", ...headers } });
