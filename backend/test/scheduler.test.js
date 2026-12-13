import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleDeadLetters, handleFeedBatch } from "../src/consumer.js";
import { enqueueDueFeeds, runMaintenance } from "../src/scheduler.js";
import { fakeFetch, fakeQueue, getArticles, getFeed, makeFeed, makeUser, NOW, rss, subscribeRow, testEnv, xmlResponse } from "./helpers.js";

describe("enqueueDueFeeds", () => {
  it("enqueues only due, enabled feeds that have a subscriber, and claims them", async () => {
    const user = await makeUser();
    const due = await makeFeed("https://a.example.com/feed", { next_fetch_at: NOW - 10 });
    const notDue = await makeFeed("https://b.example.com/feed", { next_fetch_at: NOW + 1000 });
    const orphan = await makeFeed("https://c.example.com/feed", { next_fetch_at: NOW - 10 });
    const disabled = await makeFeed("https://d.example.com/feed", { next_fetch_at: NOW - 10 });
    await env.DB.prepare("UPDATE feeds SET disabled_at = ? WHERE id = ?").bind(NOW, disabled.id).run();
    for (const f of [due, notDue, disabled]) await subscribeRow(user.id, f.id);

    const e = testEnv();
    expect(await enqueueDueFeeds(e, NOW)).toEqual({ due: 1, enqueued: 1 });
    expect(e.FEED_QUEUE.sent).toEqual([{ feedId: due.id }]);
    expect((await getFeed(due.id)).next_fetch_at).toBe(NOW + 7200); // claimed with failure-sized backoff
    expect((await getFeed(orphan.id)).next_fetch_at).toBe(NOW - 10);

    // A second tick does not enqueue the claimed feed again.
    expect((await enqueueDueFeeds(e, NOW + 300)).enqueued).toBe(0);
  });

  it("limits feeds per host per tick, most overdue first", async () => {
    const user = await makeUser();
    const ids = [];
    for (let i = 0; i < 23; i++) {
      const f = await makeFeed(`https://busy.example.com/feed/${i}`, { next_fetch_at: NOW - 100 + i });
      await subscribeRow(user.id, f.id);
      ids.push(f.id);
    }
    const other = await makeFeed("https://quiet.example.com/feed", { next_fetch_at: NOW - 1 });
    await subscribeRow(user.id, other.id);

    const e = testEnv();
    expect(await enqueueDueFeeds(e, NOW)).toEqual({ due: 24, enqueued: 21 });
    expect(e.FEED_QUEUE.sent.map((m) => m.feedId)).toEqual([...ids.slice(0, 20), other.id]);
    // The rest are still due and go out on the next tick.
    expect((await enqueueDueFeeds(e, NOW + 300)).enqueued).toBe(3);
  });

  it("makes feeds due again when the queue rejects the batch", async () => {
    const user = await makeUser();
    const feed = await makeFeed("https://a.example.com/feed", { next_fetch_at: NOW - 10 });
    await subscribeRow(user.id, feed.id);
    expect(await enqueueDueFeeds(testEnv({ FEED_QUEUE: fakeQueue({ fail: true }) }), NOW)).toEqual({ due: 1, enqueued: 0 });
    expect((await getFeed(feed.id)).next_fetch_at).toBe(NOW);
  });

  it("handles more feeds than fit in one SQL statement or queue batch", async () => {
    const user = await makeUser();
    const stmt = env.DB.prepare("INSERT INTO feeds (url, host, next_fetch_at, created_at) VALUES (?, ?, ?, ?) RETURNING id");
    const rows = await env.DB.batch(Array.from({ length: 230 }, (_, i) => stmt.bind(`https://h${i}.example.com/f`, `h${i}.example.com`, NOW - 1, NOW)));
    await env.DB.batch(rows.map((r) => env.DB.prepare("INSERT INTO subscriptions (user_id, feed_id, created_at) VALUES (?, ?, ?)").bind(user.id, r.results[0].id, NOW)));
    const e = testEnv();
    expect(await enqueueDueFeeds(e, NOW)).toEqual({ due: 230, enqueued: 230 });
    expect(e.FEED_QUEUE.sent).toHaveLength(230);
  });
});

function message(body) {
  const m = { body, acked: false, retried: null, ack() { m.acked = true; }, retry(opts) { m.retried = opts; } };
  return m;
}

describe("handleFeedBatch", () => {
  it("fetches each feed and acks, including recorded failures and unknown feeds", async () => {
    const ok = await makeFeed("https://a.example.com/feed");
    const bad = await makeFeed("https://b.example.com/feed");
    const messages = [message({ feedId: ok.id }), message({ feedId: bad.id }), message({ feedId: 99999 }), message({ nope: true })];
    const fetchImpl = fakeFetch({ [ok.url]: xmlResponse(rss([{ title: "A", link: "https://a.example.com/1" }])) });
    await handleFeedBatch({ messages }, env, { fetchImpl, now: NOW });
    expect(messages.map((m) => m.acked)).toEqual([true, true, true, true]);
    expect(await getArticles(ok.id)).toHaveLength(1);
    expect((await getFeed(bad.id)).consecutive_failures).toBe(1);
  });

  it("retries the message when storage fails", async () => {
    const feed = await makeFeed("https://a.example.com/feed");
    const m = message({ feedId: feed.id });
    const fetchImpl = fakeFetch({ [feed.url]: xmlResponse(rss([{ title: "A", link: "https://a.example.com/1" }])) });
    const brokenDb = { prepare: (sql) => env.DB.prepare(sql), batch: async () => { throw new Error("D1 unavailable"); } };
    await handleFeedBatch({ messages: [m] }, { ...env, DB: brokenDb }, { fetchImpl, now: NOW });
    expect(m.acked).toBe(false);
    expect(m.retried).toEqual({ delaySeconds: 60 });
  });
});

describe("handleDeadLetters", () => {
  it("records a failure with backoff on feeds whose fetch never completed", async () => {
    const feed = await makeFeed("https://a.example.com/feed");
    const messages = [message({ feedId: feed.id }), message({ feedId: 99999 }), message("junk")];
    await handleDeadLetters({ messages }, env, { now: NOW, random: () => 0.5 });
    expect(messages.map((m) => m.acked)).toEqual([true, true, true]);
    const row = await getFeed(feed.id);
    expect(row).toMatchObject({ consecutive_failures: 1, next_fetch_at: NOW + 7200, last_status: null });
    expect(row.last_error).toMatch(/did not complete/);
  });
});

describe("runMaintenance", () => {
  it("deletes articles that left their feed long ago, except starred ones", async () => {
    const user = await makeUser();
    const feed = await makeFeed();
    await subscribeRow(user.id, feed.id);
    const old = NOW - 31 * 86400;
    const ins = env.DB.prepare("INSERT INTO articles (feed_id, guid_hash, content_hash, published_at, first_seen_at, last_seen_in_feed_at) VALUES (?, ?, '', ?, ?, ?) RETURNING id");
    const gone = await ins.bind(feed.id, "gone", old, old, old).first();
    const starred = await ins.bind(feed.id, "starred", old, old, old).first();
    const stillListed = await ins.bind(feed.id, "listed", old, old, NOW - 60).first();
    await env.DB.prepare("INSERT INTO article_state (user_id, article_id, starred_at) VALUES (?, ?, ?)").bind(user.id, starred.id, NOW).run();
    await env.DB.prepare("INSERT INTO article_state (user_id, article_id, read_at) VALUES (?, ?, ?)").bind(user.id, gone.id, NOW).run();

    expect((await runMaintenance(env, NOW)).articlesDeleted).toBe(1);
    expect((await getArticles(feed.id)).map((a) => a.id)).toEqual([starred.id, stillListed.id]);
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM article_state").first();
    expect(n).toBe(1); // read state of the deleted article went with it
  });

  it("deletes feeds nobody has subscribed to for 30 days, and old rate-limit rows", async () => {
    const user = await makeUser();
    const old = NOW - 31 * 86400;
    const orphan = await makeFeed("https://a.example.com/feed", { created_at: old, last_fetch_at: old });
    const recentOrphan = await makeFeed("https://b.example.com/feed");
    const subscribed = await makeFeed("https://c.example.com/feed", { created_at: old, last_fetch_at: old });
    await subscribeRow(user.id, subscribed.id);
    await env.DB.prepare("INSERT INTO rate_limits VALUES (?, 'subscribe', ?, 3), (?, 'subscribe', ?, 1)").bind(user.id, old, user.id, NOW).run();

    expect(await runMaintenance(env, NOW)).toMatchObject({ feedsDeleted: 1, rateLimitRowsDeleted: 1 });
    expect(await getFeed(orphan.id)).toBeNull();
    expect(await getFeed(recentOrphan.id)).not.toBeNull();
    expect(await getFeed(subscribed.id)).not.toBeNull();
  });
});
