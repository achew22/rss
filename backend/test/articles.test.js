import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleApi } from "../src/api.js";
import { fakeQueue, makeFeed, makeUser, NOW, subscribeRow } from "./helpers.js";

function client(email) {
  const e = { ...env, FEED_QUEUE: fakeQueue(), DEV_USER_EMAIL: email, ADMIN_EMAIL: "owner@example.com" };
  const call = async (method, path, body) => {
    const res = await handleApi(new Request("https://rss.example.com" + path, {
      method, headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), e);
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  return { get: (p) => call("GET", p), post: (p, b) => call("POST", p, b), patch: (p, b) => call("PATCH", p, b), del: (p) => call("DELETE", p) };
}

/** Inserts n articles, oldest first; returns their ids. */
async function addArticles(feedId, n, { start = 0, content = "<p>body</p>" } = {}) {
  const stmt = env.DB.prepare(
    `INSERT INTO articles (feed_id, guid_hash, url, title, content_html, content_hash, published_at, first_seen_at, last_seen_in_feed_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?) RETURNING id`,
  );
  const rows = await env.DB.batch(Array.from({ length: n }, (_, i) => {
    const k = start + i;
    return stmt.bind(feedId, `g${k}`, `https://example.com/${feedId}/${k}`, `Post ${k}`, content, NOW + k, NOW, NOW);
  }));
  return rows.map((r) => r.results[0].id);
}

async function setup() {
  const a = await makeUser("a@example.com");
  const b = await makeUser("b@example.com");
  const feed = await makeFeed("https://example.com/feed.xml");
  await env.DB.prepare("UPDATE feeds SET title = 'Example' WHERE id = ?").bind(feed.id).run();
  await subscribeRow(a.id, feed.id);
  return { a, b, feed, ca: client("a@example.com"), cb: client("b@example.com") };
}

const titles = (res) => res.body.articles.map((x) => x.title);

describe("timeline", () => {
  it("lists subscribed articles newest first without bodies, and pages with a cursor", async () => {
    const { feed, ca } = await setup();
    await addArticles(feed.id, 120);
    const p1 = await ca.get("/api/articles");
    expect(p1.body.articles).toHaveLength(50);
    expect(p1.body.articles[0]).toEqual({
      id: expect.any(Number), feedId: feed.id, feedTitle: "Example", title: "Post 119",
      url: `https://example.com/${feed.id}/119`, author: null, publishedAt: NOW + 119, read: false, starred: false,
    });
    const p2 = await ca.get(`/api/articles?cursor=${p1.body.nextCursor}`);
    const p3 = await ca.get(`/api/articles?cursor=${p2.body.nextCursor}`);
    expect(titles(p2)[0]).toBe("Post 69");
    expect(p3.body.articles).toHaveLength(20);
    expect(p3.body.nextCursor).toBeNull();
    expect(new Set([...titles(p1), ...titles(p2), ...titles(p3)]).size).toBe(120);
    expect((await ca.get("/api/articles?cursor=bogus")).status).toBe(400);
  });

  it("orders articles with equal dates deterministically across pages", async () => {
    const { feed, ca } = await setup();
    await addArticles(feed.id, 60);
    await env.DB.prepare("UPDATE articles SET published_at = ?").bind(NOW).run();
    const p1 = await ca.get("/api/articles");
    const p2 = await ca.get(`/api/articles?cursor=${p1.body.nextCursor}`);
    expect(new Set([...titles(p1), ...titles(p2)]).size).toBe(60);
  });

  it("filters by feed and returns the body only for a single article", async () => {
    const { a, feed, ca } = await setup();
    const other = await makeFeed("https://other.example.com/feed");
    await subscribeRow(a.id, other.id);
    const [id] = await addArticles(feed.id, 1, { content: "<p>hi</p><script>alert(1)</script>" });
    await addArticles(other.id, 2);
    expect((await ca.get("/api/articles")).body.articles).toHaveLength(3);
    expect((await ca.get(`/api/articles?feed=${other.id}`)).body.articles).toHaveLength(2);
    // The body is returned exactly as fetched; sanitizing is the client's job.
    expect((await ca.get(`/api/articles/${id}`)).body.contentHtml).toBe("<p>hi</p><script>alert(1)</script>");
  });

  it("hides articles of feeds the user does not subscribe to", async () => {
    const { feed, cb } = await setup();
    const [id] = await addArticles(feed.id, 1);
    expect((await cb.get("/api/articles")).body.articles).toEqual([]);
    expect((await cb.get(`/api/articles?feed=${feed.id}`)).body.articles).toEqual([]);
    expect((await cb.get(`/api/articles/${id}`)).status).toBe(404);
    expect((await cb.patch(`/api/articles/${id}`, { read: true })).status).toBe(404);
    expect((await cb.post(`/api/subscriptions/${feed.id}/read`, {})).status).toBe(404);
  });
});

describe("folders", () => {
  it("moves a subscription between folders and filters the timeline by folder", async () => {
    const { a, b, feed, ca, cb } = await setup();
    const other = await makeFeed("https://other.example.com/feed");
    await subscribeRow(a.id, other.id);
    await subscribeRow(b.id, feed.id);
    await addArticles(feed.id, 2);
    await addArticles(other.id, 3);

    const moved = await ca.patch(`/api/subscriptions/${feed.id}`, { folder: "  Tech   News " });
    expect(moved.body).toMatchObject({ feedId: feed.id, folder: "Tech News" });
    expect((await ca.get(`/api/articles?folder=${encodeURIComponent("Tech News")}`)).body.articles).toHaveLength(2);
    expect((await ca.get("/api/articles?folder=Nope")).body.articles).toEqual([]);
    expect((await ca.get("/api/articles")).body.articles).toHaveLength(5);
    // Folders are per user: the same feed is unfiled for someone else.
    expect((await cb.get("/api/subscriptions")).body.subscriptions[0].folder).toBeNull();
    expect((await cb.get(`/api/articles?folder=${encodeURIComponent("Tech News")}`)).body.articles).toEqual([]);

    expect((await ca.patch(`/api/subscriptions/${feed.id}`, { folder: "" })).body.folder).toBeNull();
    expect((await ca.patch(`/api/subscriptions/${feed.id}`, { folder: null })).body.folder).toBeNull();
  });

  it("validates input and refuses feeds the user is not subscribed to", async () => {
    const { feed, ca, cb } = await setup();
    expect((await ca.patch(`/api/subscriptions/${feed.id}`, {})).status).toBe(400);
    expect((await ca.patch(`/api/subscriptions/${feed.id}`, { folder: 7 })).status).toBe(400);
    expect((await ca.patch(`/api/subscriptions/${feed.id}`, { folder: "x".repeat(101) })).status).toBe(400);
    expect((await cb.patch(`/api/subscriptions/${feed.id}`, { folder: "Mine" })).status).toBe(404);
  });
});

describe("read state", () => {
  it("marks articles read and unread per user and reports unread counts", async () => {
    const { b, feed, ca, cb } = await setup();
    await subscribeRow(b.id, feed.id);
    const ids = await addArticles(feed.id, 3);

    expect((await ca.patch(`/api/articles/${ids[0]}`, { read: true })).body.read).toBe(true);
    expect((await ca.get("/api/subscriptions")).body.subscriptions[0].unread).toBe(2);
    expect((await cb.get("/api/subscriptions")).body.subscriptions[0].unread).toBe(3); // other user unaffected
    expect(titles(await ca.get("/api/articles?unread=1"))).toEqual(["Post 2", "Post 1"]);

    expect((await ca.patch(`/api/articles/${ids[0]}`, { read: false })).body.read).toBe(false);
    expect((await ca.get("/api/subscriptions")).body.subscriptions[0].unread).toBe(3);
    expect((await ca.patch(`/api/articles/${ids[0]}`, { read: "yes" })).status).toBe(400);
    expect((await ca.patch(`/api/articles/${ids[0]}`, {})).status).toBe(400);
  });

  it("marks a feed read through a given article, leaving newer ones unread", async () => {
    const { feed, ca } = await setup();
    const ids = await addArticles(feed.id, 5);
    await ca.patch(`/api/articles/${ids[1]}`, { read: true });

    expect((await ca.post(`/api/subscriptions/${feed.id}/read`, { throughId: ids[2] })).body).toEqual({ readThroughId: ids[2] });
    expect(titles(await ca.get("/api/articles?unread=1"))).toEqual(["Post 4", "Post 3"]);
    // Redundant per-article rows are cleaned up.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM article_state").first()).n).toBe(0);

    // The watermark never moves backwards, and without throughId covers everything.
    expect((await ca.post(`/api/subscriptions/${feed.id}/read`, { throughId: ids[0] })).body.readThroughId).toBe(ids[2]);
    expect((await ca.post(`/api/subscriptions/${feed.id}/read`)).body.readThroughId).toBe(ids[4]);
    expect((await ca.get("/api/subscriptions")).body.subscriptions[0].unread).toBe(0);
    expect((await ca.post(`/api/subscriptions/${feed.id}/read`, { throughId: -1 })).status).toBe(400);
  });

  it("lets an article below the watermark be marked unread again", async () => {
    const { feed, ca } = await setup();
    const ids = await addArticles(feed.id, 3);
    await ca.post(`/api/subscriptions/${feed.id}/read`);
    expect((await ca.patch(`/api/articles/${ids[1]}`, { read: false })).body.read).toBe(false);
    expect(titles(await ca.get("/api/articles?unread=1"))).toEqual(["Post 1"]);
    expect((await ca.patch(`/api/articles/${ids[1]}`, { read: true })).body.read).toBe(true);
    expect((await ca.get("/api/subscriptions")).body.subscriptions[0].unread).toBe(0);
  });
});

describe("starring", () => {
  it("stars per user, keeps read state independent, and lists starred articles", async () => {
    const { b, feed, ca, cb } = await setup();
    await subscribeRow(b.id, feed.id);
    const ids = await addArticles(feed.id, 3);
    expect((await ca.patch(`/api/articles/${ids[1]}`, { starred: true })).body).toMatchObject({ starred: true, read: false });
    expect(titles(await ca.get("/api/articles?starred=1"))).toEqual(["Post 1"]);
    expect((await cb.get("/api/articles?starred=1")).body.articles).toEqual([]);
    await ca.patch(`/api/articles/${ids[1]}`, { read: true });
    expect((await ca.patch(`/api/articles/${ids[1]}`, { starred: false })).body).toMatchObject({ starred: false, read: true });
  });

  it("keeps starred articles readable after unsubscribing", async () => {
    const { feed, ca } = await setup();
    const ids = await addArticles(feed.id, 2);
    await ca.patch(`/api/articles/${ids[0]}`, { starred: true });
    await ca.patch(`/api/articles/${ids[1]}`, { read: true });
    expect((await ca.del(`/api/subscriptions/${feed.id}`)).status).toBe(204);

    expect((await ca.get("/api/articles")).body.articles).toEqual([]);
    expect(titles(await ca.get("/api/articles?starred=1"))).toEqual(["Post 0"]);
    expect((await ca.get(`/api/articles/${ids[0]}`)).body.contentHtml).toBe("<p>body</p>");
    expect((await ca.get(`/api/articles/${ids[1]}`)).status).toBe(404);
    expect((await ca.patch(`/api/articles/${ids[0]}`, { starred: false })).status).toBe(200);
    expect((await ca.get(`/api/articles/${ids[0]}`)).status).toBe(404);
  });

  it("returns several bodies at once, only for articles the user may see, at most 10 per request", async () => {
    const user = await makeUser("a@example.com");
    await makeUser("b@example.com");
    const mine = await makeFeed("https://mine.example.com/feed");
    const theirs = await makeFeed("https://theirs.example.com/feed");
    await subscribeRow(user.id, mine.id);
    const ids = await addArticles(mine.id, 12, { content: "<p>mine</p>" });
    const [hidden] = await addArticles(theirs.id, 1, { content: "<p>secret</p>" });
    const a = client("a@example.com");

    const some = await a.get(`/api/articles/bodies?ids=${ids[0]},${ids[1]},${hidden},999999`);
    expect(some.status).toBe(200);
    expect(some.body.articles.map((x) => x.id).sort((x, y) => x - y)).toEqual([ids[0], ids[1]]);
    expect(some.body.articles[0].contentHtml).toBe("<p>mine</p>");

    expect((await a.get(`/api/articles/bodies?ids=${ids.join(",")}`)).body.articles).toHaveLength(10);
    expect((await a.get("/api/articles/bodies")).body.articles).toEqual([]);
    expect((await a.get("/api/articles/bodies?ids=abc")).status).toBe(404);
    expect((await client("b@example.com").get(`/api/articles/bodies?ids=${ids[0]}`)).body.articles).toEqual([]);
  });
});
