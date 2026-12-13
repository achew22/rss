import { XMLParser } from "fast-xml-parser";

export const MAX_ITEMS_PER_FETCH = 200;
export const MAX_CONTENT_CHARS = 500_000;

// Atom text constructs are kept as raw markup (stopNodes) because
// type="xhtml" content is inline XML that must not be parsed into objects.
const ATOM_RAW_NODES = ["feed.entry.content", "feed.entry.summary", "feed.entry.title", "feed.title"];

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  htmlEntities: true,
  // Feeds legitimately contain thousands of escaped characters. Lifting the
  // limits is safe because the DOCTYPE is stripped before parsing, so only
  // built-in entities are expanded and they cannot grow the document.
  processEntities: { enabled: true, maxTotalExpansions: Infinity, maxExpandedLength: Infinity },
  stopNodes: ATOM_RAW_NODES,
  isArray: (name) => name === "item" || name === "entry" || name === "link" || name === "atom:link",
});

const DOCTYPE = /<!DOCTYPE[^>\[]*(\[[\s\S]*?\]\s*)?>/i;

export class FeedParseError extends Error {}

/** Parses RSS 2.0, RSS 1.0 (RDF), Atom or JSON Feed into a common shape. */
export function parseFeed(body, feedUrl) {
  const text = body.replace(/^﻿/, "").trimStart();
  let feed;
  if (text.startsWith("{")) {
    feed = parseJsonFeed(text);
  } else {
    let doc;
    try {
      doc = xml.parse(text.replace(DOCTYPE, ""));
    } catch (err) {
      throw new FeedParseError(`Invalid XML: ${err.message}`);
    }
    if (doc.rss?.channel) feed = parseRss(doc.rss.channel, doc.rss.channel.item);
    else if (doc["rdf:RDF"]) feed = parseRss(doc["rdf:RDF"].channel ?? {}, doc["rdf:RDF"].item);
    else if (doc.feed) feed = parseAtom(doc.feed);
    else throw new FeedParseError("Not an RSS, Atom or JSON feed");
  }

  feed.siteUrl = resolveUrl(feed.siteUrl, feedUrl);
  feed.items = feed.items.slice(0, MAX_ITEMS_PER_FETCH).map((item) => ({
    guid: item.guid || null,
    url: resolveUrl(item.url, feedUrl),
    title: clean(item.title),
    author: clean(item.author),
    contentHtml: (item.contentHtml || "").slice(0, MAX_CONTENT_CHARS),
    publishedAt: parseDate(item.date),
  }));
  feed.title = clean(feed.title);
  return feed;
}

function parseRss(channel, items) {
  return {
    title: text(channel.title),
    siteUrl: text(firstOf(channel.link)),
    ttlSeconds: rssTtl(channel),
    items: (items ?? []).map((item) => ({
      guid: text(item.guid) || item["@_rdf:about"],
      url: text(firstOf(item.link)) || (item.guid?.["@_isPermaLink"] !== "false" && isHttp(text(item.guid)) ? text(item.guid) : null),
      title: text(item.title),
      author: text(item["dc:creator"]) || text(item.author),
      contentHtml: text(item["content:encoded"]) || text(item.description),
      date: text(item.pubDate) || text(item["dc:date"]),
    })),
  };
}

function rssTtl(channel) {
  const ttl = Number(text(channel.ttl));
  if (ttl > 0) return ttl * 60;
  const period = { hourly: 3600, daily: 86400, weekly: 604800, monthly: 2592000, yearly: 31536000 }[text(channel["sy:updatePeriod"])];
  if (!period) return null;
  return Math.round(period / (Number(text(channel["sy:updateFrequency"])) || 1));
}

function parseAtom(feed) {
  return {
    title: atomText(feed.title),
    siteUrl: atomLink(feed.link),
    ttlSeconds: null,
    items: (feed.entry ?? []).map((entry) => ({
      guid: text(entry.id),
      url: atomLink(entry.link),
      title: atomText(entry.title),
      author: text(entry.author?.name) || text(feed.author?.name),
      contentHtml: atomText(entry.content) || atomText(entry.summary),
      date: text(entry.published) || text(entry.updated),
    })),
  };
}

function atomLink(links) {
  if (!links) return null;
  const candidates = links.filter((l) => typeof l === "object" && l["@_href"]);
  const pick = candidates.find((l) => (l["@_rel"] ?? "alternate") === "alternate") ?? candidates.find((l) => l["@_rel"] !== "self");
  return pick?.["@_href"] ?? null;
}

/** Converts a raw Atom text construct to HTML. */
function atomText(node) {
  if (node == null) return null;
  const type = typeof node === "object" ? node["@_type"] ?? "text" : "text";
  const raw = (typeof node === "object" ? node["#text"] ?? "" : String(node)).trim();
  if (type === "xhtml") return raw;
  const cdata = raw.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
  return cdata ? cdata[1] : decodeEntities(raw);
}

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, ref) => {
    if (ref[0] !== "#") return NAMED[ref.toLowerCase()];
    const code = ref[1].toLowerCase() === "x" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    try {
      return String.fromCodePoint(code);
    } catch {
      return whole;
    }
  });
}

function parseJsonFeed(body) {
  let doc;
  try {
    doc = JSON.parse(body);
  } catch (err) {
    throw new FeedParseError(`Invalid JSON: ${err.message}`);
  }
  if (typeof doc?.version !== "string" || !doc.version.includes("jsonfeed.org") || !Array.isArray(doc.items)) {
    throw new FeedParseError("Not an RSS, Atom or JSON feed");
  }
  return {
    title: str(doc.title),
    siteUrl: str(doc.home_page_url),
    ttlSeconds: null,
    items: doc.items.filter((i) => i && typeof i === "object").map((item) => ({
      guid: item.id == null ? null : String(item.id),
      url: str(item.url) || str(item.external_url),
      title: str(item.title),
      author: str(item.authors?.[0]?.name) || str(item.author?.name) || str(doc.authors?.[0]?.name),
      contentHtml: str(item.content_html) || escapeHtml(str(item.content_text) || str(item.summary) || ""),
      date: str(item.date_published) || str(item.date_modified),
    })),
  };
}

const str = (v) => (typeof v === "string" ? v : null);
const firstOf = (v) => (Array.isArray(v) ? v.find((x) => typeof x !== "object" || x["#text"]) : v);
const isHttp = (s) => typeof s === "string" && /^https?:\/\//i.test(s);
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Text of a parsed XML node, which is a string or an object with attributes. */
function text(node) {
  if (node == null) return null;
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node === "object" && node["#text"] != null) return String(node["#text"]);
  return null;
}

function clean(s) {
  if (!s) return null;
  // Titles are plain text but are commonly delivered as escaped HTML.
  const out = decodeEntities(s.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim().slice(0, 1000);
  return out || null;
}

function resolveUrl(href, base) {
  if (!href) return null;
  try {
    const url = new URL(href.trim(), base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Unix seconds, or null when the date is missing or unparseable. */
function parseDate(s) {
  if (!s) return null;
  const ms = Date.parse(s.trim());
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
