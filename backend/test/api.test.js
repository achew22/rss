import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleApi } from "../src/api.js";
import { LIMITS, REFRESH_COOLDOWN_S } from "../src/quota.js";
import { fakeQueue, getFeed, makeFeed, makeUser, NOW } from "./helpers.js";

const ORIGIN = "https://rss.example.com";

/** API client acting as `email` (dev auth), sharing one recording queue. */
function client(email, overrides = {}) {
  const e = { ...env, FEED_QUEUE: fakeQueue(), DEV_USER_EMAIL: email, ADMIN_EMAIL: "owner@example.com", ...overrides };
  const call = async (method, path, body, headers = {}) => {
    const res = await handleApi(new Request(ORIGIN + path, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), e);
    return { status: res.status, headers: res.headers, body: res.status === 204 ? null : await res.json() };
  };
  return { env: e, queue: e.FEED_QUEUE, get: (p) => call("GET", p), post: (p, b, h) => call("POST", p, b, h), patch: (p, b) => call("PATCH", p, b), del: (p) => call("DELETE", p) };
}

describe("access control", () => {
  it("gives a stranger an account that can do nothing until an admin approves it", async () => {
    const owner = client("owner@example.com");
    await owner.get("/api/me");
    const stranger = client("stranger@example.com");
    expect((await stranger.get("/api/me")).body).toMatchObject({ role: "member", pendingApproval: true, quota: { subscriptions: { limit: 0 } } });
    expect((await stranger.post("/api/subscriptions", { url: "https://example.com/feed.xml" })).status).toBe(403);
    expect(stranger.queue.sent).toEqual([]);
    expect((await stranger.get("/api/admin/users")).status).toBe(403);

    expect((await owner.get("/api/me")).body.pendingUsers).toBe(1);
    const { body } = await owner.get("/api/admin/users");
    const row = body.users.find((u) => u.email === "stranger@example.com");
    expect(row).toMatchObject({ pendingApproval: true, maxSubscriptions: 0 });
    expect((await owner.patch(`/api/admin/users/${row.id}`, { maxSubscriptions: null })).body).toMatchObject({ pendingApproval: false });
    expect((await owner.get("/api/me")).body.pendingUsers).toBe(0);
    expect((await stranger.get("/api/me")).body).toMatchObject({ pendingApproval: false });
    expect((await stranger.post("/api/subscriptions", { url: "https://example.com/feed.xml" })).status).toBe(201);
  });

  it("admits invited people with the limit the admin chose", async () => {
    const stranger = client("friend@example.com");

    const owner = client("owner@example.com");
    const invite = await owner.post("/api/admin/users", { email: " Friend@Example.com ", maxSubscriptions: 5 });
    expect(invite.status).toBe(201);
    expect(invite.body).toMatchObject({ email: "friend@example.com", role: "member", maxSubscriptions: 5, firstLoginAt: null });
    expect((await owner.post("/api/admin/users", { email: "friend@example.com" })).status).toBe(409);
    expect((await owner.post("/api/admin/users", { email: "nope" })).status).toBe(400);

    const me = await stranger.get("/api/me");
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ email: "friend@example.com", role: "member", quota: { subscriptions: { used: 0, limit: 5 } } });
  });

  it("keeps admin routes admin-only and lets an admin disable a user", async () => {
    const owner = client("owner@example.com");
    const { body: friend } = await owner.post("/api/admin/users", { email: "friend@example.com" });
    const member = client("friend@example.com");
    expect((await member.get("/api/admin/users")).status).toBe(403);
    expect((await member.post("/api/admin/users", { email: "x@example.com" })).status).toBe(403);
    // A member cannot change anyone's settings, their own included.
    const { body: ownerMe } = await owner.get("/api/me");
    for (const id of [ownerMe.id, friend.id]) {
      expect((await member.patch(`/api/admin/users/${id}`, { maxSubscriptions: 5000 })).status).toBe(403);
      expect((await member.patch(`/api/admin/users/${id}`, { disabled: true })).status).toBe(403);
    }
    expect((await owner.get("/api/admin/users")).body.users.map((u) => [u.maxSubscriptions, u.disabled])).toEqual([[null, false], [null, false]]);
    expect((await member.get("/api/me")).body.pendingUsers).toBeUndefined();

    expect((await owner.patch(`/api/admin/users/${friend.id}`, { disabled: true })).body.disabled).toBe(true);
    expect((await member.get("/api/me")).body.error).toBe("account_disabled");
    const { body: me } = await owner.get("/api/me");
    expect((await owner.patch(`/api/admin/users/${me.id}`, { disabled: true })).status).toBe(400);
    expect((await owner.get("/api/admin/users")).body.users).toHaveLength(2);
  });

  it("refuses cross-origin writes and non-JSON bodies", async () => {
    const owner = client("owner@example.com");
    const cross = await owner.post("/api/subscriptions", { url: "https://example.com/feed" }, { Origin: "https://evil.example" });
    expect(cross).toMatchObject({ status: 403, body: { error: "cross_origin" } });
    expect((await owner.post("/api/subscriptions", { url: "https://example.com/feed" }, { Origin: ORIGIN })).status).toBe(201);
    expect((await owner.post("/api/subscriptions", { url: "https://example.com/f2" }, { "Content-Type": "text/plain" })).status).toBe(415);
  });
});

describe("subscriptions", () => {
  it("shares one feed row between users and enqueues a new feed once", async () => {
    await makeUser("a@example.com");
    await makeUser("b@example.com");
    const a = client("a@example.com");
    const b = client("b@example.com");

    const first = await a.post("/api/subscriptions", { url: "HTTPS://Example.com/feed.xml#top" });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ url: "https://example.com/feed.xml", title: "https://example.com/feed.xml" });
    expect(a.queue.sent).toEqual([{ feedId: first.body.feedId }]);

    const second = await b.post("/api/subscriptions", { url: "https://example.com/feed.xml" });
    expect(second.body.feedId).toBe(first.body.feedId);
    expect(b.queue.sent).toEqual([]); // already claimed by the first subscribe

    const again = await a.post("/api/subscriptions", { url: "https://example.com/feed.xml" });
    expect(again.status).toBe(200);
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM feeds").first();
    expect(n).toBe(1);
  });

  it("isolates users: lists and deletes only the caller's subscriptions", async () => {
    await makeUser("a@example.com");
    await makeUser("b@example.com");
    const a = client("a@example.com");
    const b = client("b@example.com");
    const { body: sub } = await a.post("/api/subscriptions", { url: "https://example.com/private?token=secret" });

    expect((await b.get("/api/subscriptions")).body.subscriptions).toEqual([]);
    expect((await b.del(`/api/subscriptions/${sub.feedId}`)).status).toBe(404);
    expect((await b.post(`/api/subscriptions/${sub.feedId}/refresh`)).status).toBe(404);
    expect((await a.get("/api/subscriptions")).body.subscriptions).toHaveLength(1);

    expect((await a.del(`/api/subscriptions/${sub.feedId}`)).status).toBe(204);
    expect((await a.get("/api/subscriptions")).body.subscriptions).toEqual([]);
    expect(await getFeed(sub.feedId)).not.toBeNull(); // shared feed row stays
  });

  it("starts a new subscriber to an existing feed with the 10 newest articles unread", async () => {
    const user = await makeUser("a@example.com");
    const feed = await makeFeed("https://example.com/feed.xml", { last_fetch_at: NOW, next_fetch_at: NOW + 3600 });
    const ins = env.DB.prepare("INSERT INTO articles (feed_id, guid_hash, content_hash, published_at, first_seen_at, last_seen_in_feed_at) VALUES (?, ?, '', ?, ?, ?) RETURNING id");
    const ids = [];
    for (let i = 0; i < 25; i++) ids.push((await ins.bind(feed.id, `g${i}`, NOW, NOW, NOW).first()).id);

    await client("a@example.com").post("/api/subscriptions", { url: feed.url });
    const sub = await env.DB.prepare("SELECT read_through_id FROM subscriptions WHERE user_id = ?").bind(user.id).first();
    expect(sub.read_through_id).toBe(ids[14]);
  });

  it("rejects URLs the fetcher must not request", async () => {
    await makeUser("a@example.com");
    const a = client("a@example.com");
    for (const url of ["ftp://example.com/feed", "http://localhost:8080/feed", "http://192.168.1.1/feed", "http://169.254.169.254/", "https://user:pw@example.com/feed", "http://[::1]/feed", "", 42]) {
      expect((await a.post("/api/subscriptions", { url })).body.error, String(url)).toBe("invalid_url");
    }
    expect(a.queue.sent).toEqual([]);
  });
});

describe("quotas", () => {
  it("enforces the per-user subscription limit and reports usage", async () => {
    await makeUser("a@example.com", { max_subscriptions: 2 });
    const a = client("a@example.com");
    expect((await a.post("/api/subscriptions", { url: "https://example.com/1" })).status).toBe(201);
    expect((await a.post("/api/subscriptions", { url: "https://example.com/2" })).status).toBe(201);
    const third = await a.post("/api/subscriptions", { url: "https://example.com/3" });
    expect(third).toMatchObject({ status: 403, body: { error: "subscription_quota_exceeded", limit: 2 } });
    // Re-posting an existing subscription is not blocked by the limit.
    expect((await a.post("/api/subscriptions", { url: "https://example.com/1" })).status).toBe(200);
    expect((await a.get("/api/me")).body.quota).toMatchObject({ subscriptions: { used: 2, limit: 2 }, subscribePerHour: { used: 2 } });

    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM feeds").first();
    expect(n).toBe(2); // the refused request created no feed

    // Unsubscribing frees a slot.
    const { body } = await a.get("/api/subscriptions");
    await a.del(`/api/subscriptions/${body.subscriptions[0].feedId}`);
    expect((await a.post("/api/subscriptions", { url: "https://example.com/3" })).status).toBe(201);
  });

  it("uses the configured default limit and lets an admin override it per user", async () => {
    const owner = client("owner@example.com", { DEFAULT_MAX_SUBSCRIPTIONS: "1" });
    const { body: friend } = await owner.post("/api/admin/users", { email: "friend@example.com" });
    const member = client("friend@example.com", { DEFAULT_MAX_SUBSCRIPTIONS: "1" });
    expect((await member.post("/api/subscriptions", { url: "https://example.com/1" })).status).toBe(201);
    expect((await member.post("/api/subscriptions", { url: "https://example.com/2" })).status).toBe(403);
    expect((await owner.patch(`/api/admin/users/${friend.id}`, { maxSubscriptions: 3 })).body.maxSubscriptions).toBe(3);
    expect((await member.post("/api/subscriptions", { url: "https://example.com/2" })).status).toBe(201);
    expect((await owner.patch(`/api/admin/users/${friend.id}`, { maxSubscriptions: -1 })).status).toBe(400);
  });

  it("cannot be exceeded by concurrent requests", async () => {
    await makeUser("a@example.com", { max_subscriptions: 3 });
    const a = client("a@example.com");
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => a.post("/api/subscriptions", { url: `https://example.com/c${i}` })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM subscriptions").first();
    expect(n).toBe(3);
  });

  it("rate-limits new subscriptions per hour", async () => {
    await makeUser("a@example.com", { max_subscriptions: 1000 });
    const a = client("a@example.com");
    for (let i = 0; i < LIMITS.subscribe.limit; i++) {
      expect((await a.post("/api/subscriptions", { url: `https://example.com/r${i}` })).status).toBe(201);
    }
    const blocked = await a.post("/api/subscriptions", { url: "https://example.com/one-too-many" });
    expect(blocked).toMatchObject({ status: 429, body: { error: "rate_limited" } });
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    // Unsubscribing and re-adding does not reset the hourly count.
    const { body } = await a.get("/api/subscriptions");
    await a.del(`/api/subscriptions/${body.subscriptions[0].feedId}`);
    expect((await a.post("/api/subscriptions", { url: "https://example.com/again" })).status).toBe(429);
  });

  it("reports each feed's health", async () => {
    await makeUser("a@example.com");
    const a = client("a@example.com");
    const urls = ["pending", "ok", "failing", "broken", "never", "gone"].map((n) => `https://example.com/${n}`);
    const ids = {};
    for (const url of urls) ids[url.split("/").pop()] = (await a.post("/api/subscriptions", { url })).body.feedId;
    const set = (id, sql) => env.DB.prepare(`UPDATE feeds SET ${sql} WHERE id = ?`).bind(id).run();
    await set(ids.ok, "last_success_at = 100, last_fetch_at = 100");
    await set(ids.failing, "last_success_at = 100, consecutive_failures = 2, last_error = 'HTTP 503', last_status = 503");
    await set(ids.broken, "last_success_at = 100, consecutive_failures = 3, last_error = 'HTTP 404', last_status = 404");
    await set(ids.never, "consecutive_failures = 1, last_error = 'Not an RSS, Atom or JSON feed', last_status = 200");
    await set(ids.gone, "last_success_at = 100, disabled_at = 200, last_error = 'Feed is gone (410)', last_status = 410");

    const { body } = await a.get("/api/subscriptions");
    const status = Object.fromEntries(body.subscriptions.map((s) => [s.url.split("/").pop(), s.status]));
    expect(status).toEqual({ pending: "pending", ok: "ok", failing: "failing", broken: "broken", never: "broken", gone: "gone" });
    expect(body.subscriptions.find((s) => s.feedId === ids.broken)).toMatchObject({ consecutiveFailures: 3, lastStatus: 404, lastError: "HTTP 404" });
  });

  it("puts a gone feed back into rotation on manual refresh", async () => {
    await makeUser("a@example.com");
    const a = client("a@example.com");
    const { body: sub } = await a.post("/api/subscriptions", { url: "https://example.com/feed.xml" });
    await env.DB.prepare("UPDATE feeds SET disabled_at = 5, last_fetch_at = 5").run();
    a.queue.sent.length = 0;
    expect(await a.post(`/api/subscriptions/${sub.feedId}/refresh`)).toMatchObject({ status: 202, body: { queued: true } });
    expect(a.queue.sent).toEqual([{ feedId: sub.feedId }]);
    expect((await env.DB.prepare("SELECT disabled_at FROM feeds").first()).disabled_at).toBeNull();
  });

  it("applies a shared per-feed cooldown and a per-user hourly limit to manual refresh", async () => {
    await makeUser("a@example.com");
    await makeUser("b@example.com");
    const a = client("a@example.com");
    const b = client("b@example.com");
    const { body: sub } = await a.post("/api/subscriptions", { url: "https://example.com/feed.xml" });
    await b.post("/api/subscriptions", { url: "https://example.com/feed.xml" });
    a.queue.sent.length = 0;

    // Fetched long ago: refresh is queued.
    await env.DB.prepare("UPDATE feeds SET last_fetch_at = 1").run();
    expect(await a.post(`/api/subscriptions/${sub.feedId}/refresh`)).toMatchObject({ status: 202, body: { queued: true } });
    expect(a.queue.sent).toEqual([{ feedId: sub.feedId }]);

    // Inside the cooldown nobody can queue it again, including other subscribers.
    const refused = await b.post(`/api/subscriptions/${sub.feedId}/refresh`);
    expect(refused).toMatchObject({ status: 200, body: { queued: false, reason: "recently_fetched" } });
    expect(refused.body.retryAfter).toBeLessThanOrEqual(REFRESH_COOLDOWN_S);
    expect(b.queue.sent).toEqual([]);

    // Hourly limit per user.
    for (let i = 1; i < LIMITS.refresh.limit; i++) {
      await env.DB.prepare("UPDATE feeds SET last_fetch_at = 1").run();
      expect((await a.post(`/api/subscriptions/${sub.feedId}/refresh`)).status).toBe(202);
    }
    await env.DB.prepare("UPDATE feeds SET last_fetch_at = 1").run();
    expect((await a.post(`/api/subscriptions/${sub.feedId}/refresh`)).status).toBe(429);
    expect((await b.post(`/api/subscriptions/${sub.feedId}/refresh`)).status).toBe(202); // other users unaffected
  });
});
