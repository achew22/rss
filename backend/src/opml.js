import { XMLParser } from "fast-xml-parser";
import { DEFAULT_INTERVAL_S } from "./fetcher.js";
import { consumeRateLimit, maxSubscriptions } from "./quota.js";
import { normalizeFeedUrl } from "./url.js";
import { HttpError, nowSeconds } from "./util.js";

export const MAX_OPML_BYTES = 1024 * 1024;
const MAX_OUTLINES = 2000;
const MAX_REPORTED = 20;
const INITIAL_UNREAD = 10;

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  parseAttributeValue: false,
  htmlEntities: true,
  processEntities: { enabled: true, maxTotalExpansions: Infinity, maxExpandedLength: Infinity },
  isArray: (name) => name === "outline",
});
const DOCTYPE = /<!DOCTYPE[^>\[]*(\[[\s\S]*?\]\s*)?>/i;

// Attribute names vary in case between exporters (xmlUrl, xmlurl, XMLURL).
const attr = (node, name) => {
  const key = Object.keys(node).find((k) => k.toLowerCase() === name);
  return key && typeof node[key] === "string" ? node[key].trim() : "";
};
const plain = (s) => s.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim().slice(0, 200) || null;

/**
 * Reads the feeds out of an OPML document as { url, title, folder }.
 * A feed's folder is the outermost outline that contains it.
 */
export function parseOpml(text) {
  let doc;
  try {
    doc = xml.parse(text.replace(/^﻿/, "").replace(DOCTYPE, ""));
  } catch (err) {
    throw new HttpError(400, "invalid_opml", `Not a valid OPML file: ${err.message}`);
  }
  const opml = doc?.opml;
  if (!opml || typeof opml !== "object" || !("body" in opml)) throw new HttpError(400, "invalid_opml", "Not a valid OPML file");
  const body = typeof opml.body === "object" ? opml.body : {}; // an empty <body/> parses as ""

  const entries = [];
  let seen = 0;
  const walk = (outlines, folder) => {
    for (const node of outlines ?? []) {
      if (!node || typeof node !== "object" || ++seen > MAX_OUTLINES) return;
      const name = plain(attr(node, "title") || attr(node, "text"));
      const url = attr(node, "xmlurl");
      if (url) entries.push({ url, title: name, folder });
      walk(node.outline, folder ?? name);
    }
  };
  walk(body.outline, null);
  return entries;
}

/**
 * Subscribes the user to the feeds in an OPML document.
 *
 * Imports do not use the hourly subscribe limit, which would stop any real
 * import; they have their own limit and still respect the subscription cap.
 * New feeds are not enqueued here: the scheduler picks them up on its next
 * tick, which keeps its per-host limit in force for bulk additions.
 */
export async function importOpml(env, user, text, now = nowSeconds()) {
  const entries = parseOpml(text);
  await consumeRateLimit(env, user.id, "import", now);

  const invalid = [];
  const wanted = new Map(); // normalized url -> entry
  for (const entry of entries) {
    try {
      const { url, host } = normalizeFeedUrl(entry.url, { allowPrivate: env.ALLOW_PRIVATE_HOSTS === "true" });
      if (!wanted.has(url)) wanted.set(url, { url, host, title: entry.title, folder: entry.folder });
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      invalid.push({ url: entry.url.slice(0, 200), reason: err.message });
    }
  }

  const { results: current } = await env.DB.prepare(
    "SELECT f.url FROM subscriptions s JOIN feeds f ON f.id = s.feed_id WHERE s.user_id = ?",
  ).bind(user.id).all();
  const have = new Set(current.map((r) => r.url));
  const fresh = [...wanted.values()].filter((e) => !have.has(e.url));
  const max = maxSubscriptions(env, user);
  const room = Math.max(0, max - have.size);
  const chosen = fresh.slice(0, room);

  let imported = 0;
  if (chosen.length) {
    // Two statements whatever the number of feeds: the list travels as one
    // JSON parameter. The second re-checks the cap inside the statement, so
    // a concurrent request cannot take the user past it.
    const payload = JSON.stringify(chosen);
    const [, subs] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO feeds (url, host, title, interval_s, next_fetch_at, created_at)
         SELECT j.value ->> 'url', j.value ->> 'host', j.value ->> 'title', ?2, ?3, ?3
           FROM json_each(?1) j WHERE true
         ON CONFLICT (url) DO NOTHING`,
      ).bind(payload, DEFAULT_INTERVAL_S, now),
      env.DB.prepare(
        `INSERT INTO subscriptions (user_id, feed_id, folder, read_through_id, created_at)
         SELECT ?2, f.id, j.value ->> 'folder',
                COALESCE((SELECT a.id FROM articles a WHERE a.feed_id = f.id ORDER BY a.id DESC LIMIT 1 OFFSET ${INITIAL_UNREAD}), 0),
                ?3
           FROM json_each(?1) j JOIN feeds f ON f.url = j.value ->> 'url'
          WHERE j.key < ?4 - (SELECT COUNT(*) FROM subscriptions WHERE user_id = ?2)
         ON CONFLICT DO NOTHING`,
      ).bind(payload, user.id, now, max),
    ]);
    imported = subs.meta.changes;
  }

  return {
    found: entries.length,
    imported,
    alreadySubscribed: wanted.size - fresh.length,
    overLimit: fresh.length - imported,
    limit: max,
    invalid: invalid.slice(0, MAX_REPORTED),
    invalidCount: invalid.length,
  };
}

const escapeAttr = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    // Control characters other than tab, LF and CR are not allowed in XML.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");

/** The user's subscriptions as an OPML 2.0 document, grouped by folder. */
export async function exportOpml(env, user, now = nowSeconds()) {
  const { results } = await env.DB.prepare(
    `SELECT f.url, COALESCE(s.title_override, f.title, f.url) AS title, f.site_url AS siteUrl, s.folder
       FROM subscriptions s JOIN feeds f ON f.id = s.feed_id
      WHERE s.user_id = ? ORDER BY s.folder IS NOT NULL, s.folder COLLATE NOCASE, title COLLATE NOCASE`,
  ).bind(user.id).all();

  const outline = (r, indent) => {
    const site = r.siteUrl ? ` htmlUrl="${escapeAttr(r.siteUrl)}"` : "";
    return `${indent}<outline type="rss" text="${escapeAttr(r.title)}" title="${escapeAttr(r.title)}" xmlUrl="${escapeAttr(r.url)}"${site}/>`;
  };
  const lines = [];
  const folders = new Map();
  for (const r of results) {
    if (r.folder == null) lines.push(outline(r, "    "));
    else folders.set(r.folder, [...(folders.get(r.folder) ?? []), r]);
  }
  for (const [name, rows] of folders) {
    lines.push(`    <outline text="${escapeAttr(name)}" title="${escapeAttr(name)}">`, ...rows.map((r) => outline(r, "      ")), "    </outline>");
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    "  <head>",
    "    <title>RSS subscriptions</title>",
    `    <dateCreated>${new Date(now * 1000).toUTCString()}</dateCreated>`,
    "  </head>",
    "  <body>",
    ...lines,
    "  </body>",
    "</opml>",
    "",
  ].join("\n");
}
