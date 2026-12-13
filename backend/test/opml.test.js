import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleApi } from "../src/api.js";
import { parseOpml } from "../src/opml.js";
import { LIMITS } from "../src/quota.js";
import { enqueueDueFeeds } from "../src/scheduler.js";
import { fakeQueue, makeFeed, makeUser, NOW, subscribeRow } from "./helpers.js";

function client(email) {
  const e = { ...env, FEED_QUEUE: fakeQueue(), DEV_USER_EMAIL: email, ADMIN_EMAIL: "owner@example.com" };
  const send = (method, path, body, headers = {}) =>
    handleApi(new Request("https://rss.example.com" + path, { method, body, headers }), e);
  return {
    env: e,
    importOpml: async (text, headers = { "Content-Type": "text/x-opml" }) => {
      const res = await send("POST", "/api/opml", text, headers);
      return { status: res.status, body: await res.json() };
    },
    exportOpml: () => send("GET", "/api/opml"),
    subscriptions: async () => (await (await send("GET", "/api/subscriptions")).json()).subscriptions,
  };
}

const opml = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0"><head><title>x</title></head><body>${body}</body></opml>`;
const feedOutline = (url, title = "T") => `<outline type="rss" text="${title}" xmlUrl="${url}"/>`;

describe("parseOpml", () => {
  it("reads nested outlines, folders, and attribute names in any case", () => {
    expect(parseOpml(opml(`
      <outline text="Top &amp; Level" title="ignored when text differs" xmlUrl="https://a.example.com/feed" htmlUrl="https://a.example.com/"/>
      <outline text="Tech">
        <outline title="B" XMLURL="https://b.example.com/rss"/>
        <outline text="Nested">
          <outline text="C" xmlurl="https://c.example.com/atom.xml"/>
        </outline>
      </outline>
      <outline text="Empty folder"/>`))).toEqual([
      { url: "https://a.example.com/feed", title: "ignored when text differs", folder: null },
      { url: "https://b.example.com/rss", title: "B", folder: "Tech" },
      { url: "https://c.example.com/atom.xml", title: "C", folder: "Tech" },
    ]);
  });

  it("rejects documents that are not OPML", () => {
    for (const text of ["", "not xml at all", "<rss><channel/></rss>", '{"json": true}']) {
      expect(() => parseOpml(text), text).toThrow(expect.objectContaining({ status: 400, code: "invalid_opml" }));
    }
    expect(parseOpml(opml(""))).toEqual([]);
  });

  it("does not expand entities declared in a DOCTYPE", () => {
    const text = `<?xml version="1.0"?><!DOCTYPE opml [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]>
      <opml><body><outline text="&b;&b;" xmlUrl="https://a.example.com/feed"/></body></opml>`;
    expect(parseOpml(text)[0].title).not.toContain("aaaa");
  });
});

describe("import", () => {
  it("subscribes to new feeds, keeps folders, and reports duplicates and invalid entries", async () => {
    const user = await makeUser("a@example.com");
    const existing = await makeFeed("https://have.example.com/feed");
    await subscribeRow(user.id, existing.id);
    const a = client("a@example.com");

    const res = await a.importOpml(opml(`
      ${feedOutline("https://have.example.com/feed")}
      ${feedOutline("https://new1.example.com/feed", "New &lt;b&gt;One&lt;/b&gt;")}
      ${feedOutline("HTTPS://New1.example.com/feed#frag")}
      <outline text="News">${feedOutline("https://new2.example.com/rss", "Two")}</outline>
      ${feedOutline("http://localhost/feed")}
      ${feedOutline("ftp://files.example.com/feed")}`));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      found: 6, imported: 2, alreadySubscribed: 1, overLimit: 0, limit: 200, invalidCount: 2,
      invalid: [
        { url: "http://localhost/feed", reason: "Feed URL host is not allowed" },
        { url: "ftp://files.example.com/feed", reason: "Feed URL must be http or https" },
      ],
    });
    const subs = await a.subscriptions();
    expect(subs.map((s) => [s.url, s.title, s.folder])).toEqual([
      ["https://have.example.com/feed", "https://have.example.com/feed", null],
      ["https://new1.example.com/feed", "New One", null], // OPML title shown until the first fetch
      ["https://new2.example.com/rss", "Two", "News"],
    ]);
  });

  it("leaves fetching to the scheduler, which then enqueues the new feeds", async () => {
    await makeUser("a@example.com");
    const a = client("a@example.com");
    await a.importOpml(opml(feedOutline("https://one.example.com/feed") + feedOutline("https://two.example.com/feed")));
    expect(a.env.FEED_QUEUE.sent).toEqual([]);
    expect(await enqueueDueFeeds(a.env)).toEqual({ due: 2, enqueued: 2 });
  });

  it("shares feeds with other users and does not replace an existing feed title", async () => {
    await makeUser("a@example.com");
    await makeUser("b@example.com");
    const shared = await makeFeed("https://shared.example.com/feed");
    await env.DB.prepare("UPDATE feeds SET title = 'Real Title' WHERE id = ?").bind(shared.id).run();
    const [a, b] = [client("a@example.com"), client("b@example.com")];
    await a.importOpml(opml(feedOutline("https://shared.example.com/feed", "My Name For It")));
    await b.importOpml(opml(feedOutline("https://shared.example.com/feed")));
    expect((await a.subscriptions())[0]).toMatchObject({ feedId: shared.id, title: "Real Title" });
    expect((await b.subscriptions())[0].feedId).toBe(shared.id);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM feeds").first()).n).toBe(1);
  });

  it("stops at the subscription limit, in file order, without creating unused feeds", async () => {
    await makeUser("a@example.com", { max_subscriptions: 3 });
    const a = client("a@example.com");
    const res = await a.importOpml(opml(Array.from({ length: 5 }, (_, i) => feedOutline(`https://f${i}.example.com/feed`)).join("")));
    expect(res.body).toMatchObject({ found: 5, imported: 3, overLimit: 2, limit: 3 });
    expect((await a.subscriptions()).map((s) => s.url)).toEqual([0, 1, 2].map((i) => `https://f${i}.example.com/feed`));
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM feeds").first()).n).toBe(3);
    // A second import cannot exceed the limit either.
    expect((await a.importOpml(opml(feedOutline("https://f9.example.com/feed")))).body).toMatchObject({ imported: 0, overLimit: 1 });
  });

  it("handles a large import in one request and is not blocked by the hourly subscribe limit", async () => {
    await makeUser("a@example.com");
    const a = client("a@example.com");
    const n = 180;
    expect(n).toBeGreaterThan(LIMITS.subscribe.limit);
    const res = await a.importOpml(opml(Array.from({ length: n }, (_, i) => feedOutline(`https://h${i}.example.com/feed`, `Feed ${i}`)).join("")));
    expect(res.body).toMatchObject({ found: n, imported: n, overLimit: 0 });
    expect(await a.subscriptions()).toHaveLength(n);
  });

  it("limits imports per hour and rejects oversized or invalid files", async () => {
    await makeUser("a@example.com");
    const a = client("a@example.com");
    expect((await a.importOpml("<html></html>")).body.error).toBe("invalid_opml");
    expect((await a.importOpml("x".repeat(1024 * 1024 + 1))).status).toBe(413);
    for (let i = 0; i < LIMITS.import.limit; i++) expect((await a.importOpml(opml(""))).status).toBe(200);
    expect((await a.importOpml(opml(""))).status).toBe(429);
  });
});

describe("export", () => {
  it("exports subscriptions grouped by folder, escaped, as a download", async () => {
    const user = await makeUser("a@example.com");
    const other = await makeUser("b@example.com");
    const plain = await makeFeed("https://a.example.com/feed?x=1&y=2");
    const inFolder = await makeFeed("https://b.example.com/rss");
    const notMine = await makeFeed("https://secret.example.com/feed?token=abc");
    await env.DB.prepare("UPDATE feeds SET title = 'Tom & \"Jerry\" <3', site_url = 'https://a.example.com/' WHERE id = ?").bind(plain.id).run();
    await subscribeRow(user.id, plain.id);
    await subscribeRow(user.id, inFolder.id);
    await subscribeRow(other.id, notMine.id);
    await env.DB.prepare("UPDATE subscriptions SET folder = 'Tech & Science' WHERE feed_id = ?").bind(inFolder.id).run();

    const res = await client("a@example.com").exportOpml();
    expect(res.headers.get("Content-Type")).toBe("text/x-opml; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="subscriptions.opml"');
    const text = await res.text();
    expect(text).toContain('<outline type="rss" text="Tom &amp; &quot;Jerry&quot; &lt;3" title="Tom &amp; &quot;Jerry&quot; &lt;3" xmlUrl="https://a.example.com/feed?x=1&amp;y=2" htmlUrl="https://a.example.com/"/>');
    expect(text).toContain('<outline text="Tech &amp; Science" title="Tech &amp; Science">');
    expect(text).not.toContain("secret.example.com");
    expect(parseOpml(text)).toEqual([
      { url: "https://a.example.com/feed?x=1&y=2", title: 'Tom & "Jerry" <3', folder: null },
      { url: "https://b.example.com/rss", title: "https://b.example.com/rss", folder: "Tech & Science" },
    ]);
  });

  it("round-trips: another user importing the export gets the same feeds and folders", async () => {
    await makeUser("a@example.com");
    await makeUser("b@example.com");
    const [a, b] = [client("a@example.com"), client("b@example.com")];
    await a.importOpml(opml(`${feedOutline("https://one.example.com/feed", "One")}<outline text="Folder">${feedOutline("https://two.example.com/feed", "Two")}</outline>`));
    const exported = await (await a.exportOpml()).text();
    expect((await b.importOpml(exported)).body).toMatchObject({ found: 2, imported: 2 });
    const pick = (subs) => subs.map((s) => [s.feedId, s.title, s.folder]);
    expect(pick(await b.subscriptions())).toEqual(pick(await a.subscriptions()));
  });
});
