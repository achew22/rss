import { describe, expect, it } from "vitest";
import { FeedParseError, MAX_ITEMS_PER_FETCH, parseFeed } from "../src/parser.js";
import { rss } from "./helpers.js";

const URL_ = "https://example.com/feed.xml";

describe("parseFeed", () => {
  it("parses RSS 2.0 with content:encoded, dc:creator, CDATA and relative links", () => {
    const feed = parseFeed(`<?xml version="1.0"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">
      <channel><title>Blog &amp; Co</title><link>https://example.com/</link><ttl>120</ttl>
      <atom:link href="https://example.com/feed.xml" rel="self"/>
      <item><title><![CDATA[Hello <b>World</b>]]></title><link>/posts/1</link>
        <guid isPermaLink="false">abc-1</guid><dc:creator>Ann</dc:creator>
        <pubDate>Tue, 02 Jan 2024 03:04:05 GMT</pubDate>
        <description>short</description><content:encoded><![CDATA[<p>Full &amp; long</p>]]></content:encoded></item>
      </channel></rss>`, URL_);
    expect(feed.title).toBe("Blog & Co");
    expect(feed.siteUrl).toBe("https://example.com/");
    expect(feed.ttlSeconds).toBe(7200);
    expect(feed.items).toEqual([{
      guid: "abc-1", url: "https://example.com/posts/1", title: "Hello World", author: "Ann",
      contentHtml: "<p>Full &amp; long</p>", publishedAt: Date.UTC(2024, 0, 2, 3, 4, 5) / 1000,
    }]);
  });

  it("uses a permalink guid as the link when there is no link element", () => {
    const feed = parseFeed(`<rss><channel><title>t</title><item><guid>https://example.com/p/9</guid></item></channel></rss>`, URL_);
    expect(feed.items[0].url).toBe("https://example.com/p/9");
    expect(feed.items[0].publishedAt).toBeNull();
  });

  it("parses Atom with html, xhtml and CDATA content", () => {
    const feed = parseFeed(`<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom"><title type="html">Atom &amp;amp; Eve</title>
      <link rel="self" href="https://example.com/atom.xml"/><link href="https://example.com/"/>
      <author><name>Feed Author</name></author>
      <entry><id>urn:1</id><title>One</title><link rel="alternate" href="https://example.com/1"/>
        <updated>2024-01-02T00:00:00Z</updated><published>2024-01-01T00:00:00Z</published>
        <content type="html">&lt;p&gt;escaped &amp;amp; html&lt;/p&gt;</content></entry>
      <entry><id>urn:2</id><title>Two</title><link href="https://example.com/2"/><updated>2024-01-03T00:00:00Z</updated>
        <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>inline <em>xhtml</em></p></div></content></entry>
      <entry><id>urn:3</id><title>Three</title><link href="https://example.com/3"/><updated>2024-01-04T00:00:00Z</updated>
        <summary type="html"><![CDATA[<p>cdata</p>]]></summary><author><name>Bob</name></author></entry>
      </feed>`, URL_);
    expect(feed.title).toBe("Atom & Eve");
    expect(feed.siteUrl).toBe("https://example.com/");
    expect(feed.items.map((i) => i.contentHtml)).toEqual([
      "<p>escaped &amp; html</p>",
      '<div xmlns="http://www.w3.org/1999/xhtml"><p>inline <em>xhtml</em></p></div>',
      "<p>cdata</p>",
    ]);
    expect(feed.items[0].publishedAt).toBe(Date.UTC(2024, 0, 1) / 1000);
    expect(feed.items.map((i) => i.author)).toEqual(["Feed Author", "Feed Author", "Bob"]);
    expect(feed.items[1].url).toBe("https://example.com/2");
  });

  it("parses RSS 1.0 (RDF)", () => {
    const feed = parseFeed(`<?xml version="1.0"?>
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <channel rdf:about="https://example.com/"><title>RDF Feed</title><link>https://example.com/</link></channel>
      <item rdf:about="https://example.com/a"><title>A</title><link>https://example.com/a</link><dc:date>2024-02-01T00:00:00Z</dc:date></item>
      </rdf:RDF>`, URL_);
    expect(feed.title).toBe("RDF Feed");
    expect(feed.items[0]).toMatchObject({ guid: "https://example.com/a", title: "A", publishedAt: Date.UTC(2024, 1, 1) / 1000 });
  });

  it("parses JSON Feed", () => {
    const feed = parseFeed(JSON.stringify({
      version: "https://jsonfeed.org/version/1.1", title: "JF", home_page_url: "https://example.com/",
      items: [{ id: 7, url: "https://example.com/7", title: "Seven", content_text: "a < b", date_published: "2024-03-01T00:00:00Z", authors: [{ name: "Cy" }] }],
    }), URL_);
    expect(feed.items[0]).toEqual({
      guid: "7", url: "https://example.com/7", title: "Seven", author: "Cy",
      contentHtml: "a &lt; b", publishedAt: Date.UTC(2024, 2, 1) / 1000,
    });
  });

  it("handles a large feed with tens of thousands of escaped characters", () => {
    const body = "&lt;p&gt;x &amp; y&lt;/p&gt;".repeat(400);
    const items = Array.from({ length: 150 }, (_, i) => ({ title: `T${i}`, link: `https://example.com/${i}`, body }));
    const feed = parseFeed(rss(items), URL_);
    expect(feed.items).toHaveLength(150);
    expect(feed.items[0].contentHtml).toBe("<p>x & y</p>".repeat(400));
  });

  it("does not expand entities declared in a DOCTYPE", () => {
    const feed = parseFeed(`<?xml version="1.0"?>
      <!DOCTYPE rss [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]>
      <rss><channel><title>t</title><item><title>x</title><description>&b;&b;&b;</description></item></channel></rss>`, URL_);
    expect(feed.items[0].contentHtml).not.toContain("aaaa");
  });

  it("caps the number of items", () => {
    const items = Array.from({ length: MAX_ITEMS_PER_FETCH + 50 }, (_, i) => ({ title: `T${i}`, link: `https://example.com/${i}` }));
    expect(parseFeed(rss(items), URL_).items).toHaveLength(MAX_ITEMS_PER_FETCH);
  });

  it("rejects documents that are not feeds", () => {
    expect(() => parseFeed("<html><body>nope</body></html>", URL_)).toThrow(FeedParseError);
    expect(() => parseFeed('{"hello": "world"}', URL_)).toThrow(FeedParseError);
    expect(() => parseFeed("{not json", URL_)).toThrow(FeedParseError);
  });

  it("drops non-http links", () => {
    const feed = parseFeed(rss([{ title: "x", link: "javascript:alert(1)", guid: "g" }]), URL_);
    expect(feed.items[0].url).toBeNull();
  });
});
