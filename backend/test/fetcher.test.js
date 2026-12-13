import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { backoffSeconds, fetchFeed, MAX_INTERVAL_S, MIN_INTERVAL_S, nextIntervalSeconds } from "../src/fetcher.js";
import { fakeFetch, getArticles, getFeed, makeFeed, NOW, rss, xmlResponse } from "./helpers.js";

const URL_ = "https://example.com/feed.xml";
const deps = (fetchImpl, now = NOW) => ({ fetchImpl, now, random: () => 0.5 }); // 0.5 => no jitter
const two = [
  { title: "Old", link: "https://example.com/1", date: "Mon, 01 Jan 2024 00:00:00 GMT" },
  { title: "New", link: "https://example.com/2", date: "Tue, 02 Jan 2024 00:00:00 GMT" },
];

describe("interval policy", () => {
  it("halves on new items and grows by half when quiet, within bounds", () => {
    expect(nextIntervalSeconds(3600, { hadNewItems: true })).toBe(1800);
    expect(nextIntervalSeconds(3600, { hadNewItems: false })).toBe(5400);
    expect(nextIntervalSeconds(MIN_INTERVAL_S, { hadNewItems: true })).toBe(MIN_INTERVAL_S);
    expect(nextIntervalSeconds(MAX_INTERVAL_S, { hadNewItems: false })).toBe(MAX_INTERVAL_S);
  });
  it("treats the server's cache lifetime as a lower bound", () => {
    expect(nextIntervalSeconds(3600, { hadNewItems: true, serverMinS: 7200 })).toBe(7200);
    expect(nextIntervalSeconds(3600, { hadNewItems: true, serverMinS: 10 * 86400 })).toBe(MAX_INTERVAL_S);
  });
  it("backs off exponentially up to a day", () => {
    expect(backoffSeconds(3600, 1)).toBe(7200);
    expect(backoffSeconds(3600, 3)).toBe(28800);
    expect(backoffSeconds(3600, 30)).toBe(86400);
  });
});

describe("fetchFeed", () => {
  it("stores articles and feed metadata on first fetch", async () => {
    const feed = await makeFeed(URL_);
    const f = fakeFetch({ [URL_]: xmlResponse(rss(two), { ETag: '"v1"', "Last-Modified": "Tue, 02 Jan 2024 00:00:00 GMT" }) });
    expect(await fetchFeed(env, feed.id, deps(f))).toEqual({ status: "updated", newItems: 2 });

    const articles = await getArticles(feed.id);
    expect(articles.map((a) => a.title)).toEqual(["Old", "New"]); // ids follow publication order
    expect(articles[0]).toMatchObject({ url: "https://example.com/1", first_seen_at: NOW, last_seen_in_feed_at: NOW });
    expect(await getFeed(feed.id)).toMatchObject({
      title: "Example Blog", site_url: "https://example.com/", etag: '"v1"',
      interval_s: 3600, next_fetch_at: NOW + 3600, last_success_at: NOW, consecutive_failures: 0, last_status: 200,
    });
  });

  it("sends validators and reschedules without parsing on 304", async () => {
    const feed = await makeFeed(URL_, { etag: '"v1"', last_modified: "Tue, 02 Jan 2024 00:00:00 GMT", last_success_at: NOW - 3600 });
    const f = fakeFetch({ [URL_]: new Response(null, { status: 304 }) });
    expect((await fetchFeed(env, feed.id, deps(f))).status).toBe("not_modified");
    expect(f.calls[0].headers).toMatchObject({ "If-None-Match": '"v1"', "If-Modified-Since": "Tue, 02 Jan 2024 00:00:00 GMT" });
    expect(await getFeed(feed.id)).toMatchObject({ etag: '"v1"', interval_s: 5400, next_fetch_at: NOW + 5400, last_status: 304 });
  });

  it("treats an identical body as not modified when the server ignores validators", async () => {
    const feed = await makeFeed(URL_);
    const f = fakeFetch({ [URL_]: xmlResponse(rss(two)) });
    await fetchFeed(env, feed.id, deps(f));
    expect(await fetchFeed(env, feed.id, deps(f, NOW + 3600))).toEqual({ status: "not_modified", newItems: 0 });
    expect((await getArticles(feed.id))[0].last_seen_in_feed_at).toBe(NOW);
  });

  it("inserts only new items, polls sooner, and keeps ids and dates of edited items", async () => {
    const feed = await makeFeed(URL_);
    await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: xmlResponse(rss(two)) })));
    const before = await getArticles(feed.id);

    const next = [
      { ...two[1], title: "New (edited)", date: "Wed, 03 Jan 2024 00:00:00 GMT" },
      { title: "Newest", link: "https://example.com/3", date: "Thu, 04 Jan 2024 00:00:00 GMT" },
    ];
    const later = NOW + 3600;
    expect(await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: xmlResponse(rss(next)) }), later)))
      .toEqual({ status: "updated", newItems: 1 });

    const after = await getArticles(feed.id);
    expect(after.map((a) => a.title)).toEqual(["Old", "New (edited)", "Newest"]);
    expect(after[1]).toMatchObject({ id: before[1].id, published_at: before[1].published_at, first_seen_at: NOW, last_seen_in_feed_at: later });
    expect(after[0].last_seen_in_feed_at).toBe(NOW); // dropped out of the feed
    expect((await getFeed(feed.id)).interval_s).toBe(1800);
  });

  it("collapses duplicate guids within one document", async () => {
    const feed = await makeFeed(URL_);
    const dup = [{ title: "A", link: "https://example.com/a", guid: "same" }, { title: "B", link: "https://example.com/b", guid: "same" }];
    expect((await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: xmlResponse(rss(dup)) })))).newItems).toBe(1);
    expect((await getArticles(feed.id)).map((a) => a.title)).toEqual(["A"]);
  });

  it("stamps future-dated and undated items with the time first seen", async () => {
    const feed = await makeFeed(URL_);
    const items = [{ title: "Future", link: "https://example.com/f", date: "Fri, 01 Jan 2100 00:00:00 GMT" }, { title: "Undated", link: "https://example.com/u", date: "garbage" }];
    await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: xmlResponse(rss(items)) })));
    expect((await getArticles(feed.id)).map((a) => a.published_at)).toEqual([NOW, NOW]);
  });

  it("uses the RSS ttl as a lower bound for the interval", async () => {
    const feed = await makeFeed(URL_);
    await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: xmlResponse(rss(two, "<ttl>180</ttl>")) })));
    expect((await getFeed(feed.id)).interval_s).toBe(180 * 60);
  });

  it("records failures with exponential backoff and keeps existing articles", async () => {
    const feed = await makeFeed(URL_);
    await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: xmlResponse(rss(two)) })));

    const down = fakeFetch({ [URL_]: new Response("oops", { status: 500 }) });
    expect((await fetchFeed(env, feed.id, deps(down, NOW + 10))).status).toBe("failed");
    expect(await getFeed(feed.id)).toMatchObject({ consecutive_failures: 1, last_status: 500, last_error: "HTTP 500", next_fetch_at: NOW + 10 + 7200 });
    await fetchFeed(env, feed.id, deps(down, NOW + 20));
    expect(await getFeed(feed.id)).toMatchObject({ consecutive_failures: 2, next_fetch_at: NOW + 20 + 14400 });
    expect(await getArticles(feed.id)).toHaveLength(2);

    await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: xmlResponse(rss([...two, { title: "3", link: "https://example.com/3" }])) }), NOW + 30));
    expect(await getFeed(feed.id)).toMatchObject({ consecutive_failures: 0, last_error: null });
  });

  it("records network errors and unparseable bodies as failures", async () => {
    const a = await makeFeed(URL_);
    await fetchFeed(env, a.id, deps(fakeFetch({})));
    expect(await getFeed(a.id)).toMatchObject({ consecutive_failures: 1, last_status: null });
    expect((await getFeed(a.id)).last_error).toContain("ECONNREFUSED");

    const b = await makeFeed("https://example.com/page");
    await fetchFeed(env, b.id, deps(fakeFetch({ "https://example.com/page": new Response("<html><body>hi</body></html>") })));
    expect(await getFeed(b.id)).toMatchObject({ consecutive_failures: 1, last_status: 200, last_error: "Not an RSS, Atom or JSON feed" });
  });

  it("honours Retry-After on 429 when it exceeds the backoff", async () => {
    const feed = await makeFeed(URL_);
    await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: new Response("", { status: 429, headers: { "Retry-After": "40000" } }) })));
    expect((await getFeed(feed.id)).next_fetch_at).toBe(NOW + 40000);
  });

  it("disables a feed that returns 410", async () => {
    const feed = await makeFeed(URL_);
    expect((await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: new Response("", { status: 410 }) })))).status).toBe("gone");
    expect((await getFeed(feed.id)).disabled_at).toBe(NOW);
    expect((await fetchFeed(env, feed.id, deps(fakeFetch({})))).status).toBe("skipped");
  });

  it("stores the new URL after a permanent redirect but not after a temporary one", async () => {
    const moved = "https://new.example.org/feed.xml";
    const routes = (status) => ({
      [URL_]: new Response(null, { status, headers: { Location: moved } }),
      [moved]: xmlResponse(rss(two)),
    });
    const perm = await makeFeed(URL_);
    await fetchFeed(env, perm.id, deps(fakeFetch(routes(301))));
    expect(await getFeed(perm.id)).toMatchObject({ url: moved, host: "new.example.org" });
    expect(await getArticles(perm.id)).toHaveLength(2);

    const temp = await makeFeed("https://example.com/other.xml");
    await fetchFeed(env, temp.id, deps(fakeFetch({ ...routes(302), "https://example.com/other.xml": new Response(null, { status: 302, headers: { Location: "https://cdn.example.net/f.xml" } }), "https://cdn.example.net/f.xml": xmlResponse(rss(two)) })));
    expect((await getFeed(temp.id)).url).toBe("https://example.com/other.xml");
  });

  it("keeps its URL when a permanent redirect points at another feed's URL", async () => {
    const other = await makeFeed("https://new.example.org/feed.xml");
    const feed = await makeFeed(URL_);
    await fetchFeed(env, feed.id, deps(fakeFetch({
      [URL_]: new Response(null, { status: 308, headers: { Location: other.url } }),
      [other.url]: xmlResponse(rss(two)),
    })));
    expect(await getFeed(feed.id)).toMatchObject({ url: URL_, last_status: 200 });
  });

  it("refuses redirects to private hosts and redirect loops", async () => {
    const a = await makeFeed(URL_);
    await fetchFeed(env, a.id, deps(fakeFetch({ [URL_]: new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest/meta-data" } }) })));
    expect(await getFeed(a.id)).toMatchObject({ consecutive_failures: 1, last_error: "Feed URL host is not allowed" });

    const b = await makeFeed("https://loop.example.com/");
    await fetchFeed(env, b.id, deps(fakeFetch({ "https://loop.example.com/": () => new Response(null, { status: 302, headers: { Location: "https://loop.example.com/" } }) })));
    expect((await getFeed(b.id)).last_error).toBe("Too many redirects");
  });

  it("rejects bodies over the size cap", async () => {
    const feed = await makeFeed(URL_);
    const big = new Uint8Array(5 * 1024 * 1024 + 1).fill(32);
    await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: () => new Response(big) })));
    expect((await getFeed(feed.id)).last_error).toMatch(/larger than/);
  });

  it("decodes non-UTF-8 feeds using the XML declaration", async () => {
    const feed = await makeFeed(URL_);
    const body = rss([{ title: "Café", link: "https://example.com/c" }]).replace("UTF-8", "ISO-8859-1");
    const latin1 = Uint8Array.from(body, (c) => c.charCodeAt(0));
    await fetchFeed(env, feed.id, deps(fakeFetch({ [URL_]: () => new Response(latin1) })));
    expect((await getArticles(feed.id))[0].title).toBe("Café");
  });
});
