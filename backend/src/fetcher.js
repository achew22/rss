import { FeedParseError, parseFeed } from "./parser.js";
import { assertFetchableUrl } from "./url.js";
import { nowSeconds, sha256Hex } from "./util.js";

export const MIN_INTERVAL_S = 15 * 60;
export const MAX_INTERVAL_S = 12 * 3600;
export const MAX_BACKOFF_S = 24 * 3600;
export const DEFAULT_INTERVAL_S = 3600;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const USER_AGENT = "rss-backend/1.0 (feed reader)";

/** Backoff after `failures` consecutive failed fetches. */
export function backoffSeconds(intervalS, failures) {
  return Math.min(intervalS * 2 ** Math.min(failures, 10), MAX_BACKOFF_S);
}

/**
 * Next polling interval after a successful fetch. Feeds that just published
 * are polled sooner, quiet feeds progressively less often. A server-declared
 * cache lifetime (Cache-Control max-age, RSS ttl) is a lower bound.
 */
export function nextIntervalSeconds(currentS, { hadNewItems, serverMinS }) {
  const adapted = hadNewItems ? currentS / 2 : currentS * 1.5;
  const floor = Math.max(MIN_INTERVAL_S, Math.min(serverMinS || 0, MAX_INTERVAL_S));
  return Math.round(Math.min(Math.max(adapted, floor), MAX_INTERVAL_S));
}

const jitter = (seconds, random) => Math.round(seconds * (0.9 + 0.2 * random()));

/**
 * Fetches one feed and records the outcome. Network, HTTP and parse failures
 * are recorded on the feed row and do not throw; only storage errors throw,
 * so the queue consumer can retry the message.
 *
 * Returns { status: "skipped" | "not_modified" | "updated" | "failed" | "gone", newItems }.
 */
export async function fetchFeed(env, feedId, deps = {}) {
  const { fetchImpl = fetch, now = nowSeconds(), random = Math.random } = deps;
  const feed = await env.DB.prepare("SELECT * FROM feeds WHERE id = ?").bind(feedId).first();
  if (!feed || feed.disabled_at) return { status: "skipped", newItems: 0 };

  let res;
  try {
    res = await httpGet(feed, fetchImpl, env.ALLOW_PRIVATE_HOSTS === "true");
  } catch (err) {
    return recordFailure(env, feed, now, random, { status: null, error: describeError(err) });
  }

  // A permanent redirect that lands on a URL another feed row already holds
  // is ignored (UPDATE OR IGNORE): merging rows would lose read state.
  const urlUpdate = res.permanentUrl && res.permanentUrl !== feed.url
    ? env.DB.prepare("UPDATE OR IGNORE feeds SET url = ?, host = ? WHERE id = ?")
        .bind(res.permanentUrl, new URL(res.permanentUrl).host, feed.id)
    : null;

  if (res.status === 410) {
    await env.DB.prepare(
      "UPDATE feeds SET disabled_at = ?, last_fetch_at = ?, last_status = 410, last_error = 'Feed is gone (410)' WHERE id = ?",
    ).bind(now, now, feed.id).run();
    return { status: "gone", newItems: 0 };
  }

  if (res.status === 304 || (res.status === 200 && res.bodyHash === feed.body_hash)) {
    const interval = nextIntervalSeconds(feed.interval_s, { hadNewItems: false, serverMinS: res.maxAgeS });
    await runAll(env, [
      urlUpdate,
      successUpdate(env, feed, now, random, { interval, res, title: feed.title, siteUrl: feed.site_url }),
    ]);
    return { status: "not_modified", newItems: 0 };
  }

  if (res.status !== 200) {
    return recordFailure(env, feed, now, random, {
      status: res.status,
      error: `HTTP ${res.status}`,
      retryAfterS: res.status === 429 || res.status === 503 ? res.retryAfterS : null,
    });
  }

  let parsed;
  try {
    parsed = parseFeed(res.text, res.finalUrl);
  } catch (err) {
    if (!(err instanceof FeedParseError)) throw err;
    return recordFailure(env, feed, now, random, { status: 200, error: err.message });
  }

  const rows = await Promise.all(parsed.items.map((item) => toArticleRow(item, now)));
  // Later duplicates of a guid within one document are dropped.
  const unique = [...new Map(rows.reverse().map((r) => [r.guidHash, r])).values()].reverse();

  const count = env.DB.prepare("SELECT COUNT(*) AS n FROM articles WHERE feed_id = ?").bind(feed.id);
  const upsert = env.DB.prepare(
    `INSERT INTO articles (feed_id, guid_hash, url, title, author, content_html, content_hash,
                           published_at, first_seen_at, last_seen_in_feed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (feed_id, guid_hash) DO UPDATE SET
       url = excluded.url, title = excluded.title, author = excluded.author,
       content_html = excluded.content_html, content_hash = excluded.content_hash,
       last_seen_in_feed_at = excluded.last_seen_in_feed_at`,
  );
  // Oldest first, so article ids increase with publication order.
  const ordered = [...unique].sort((a, b) => a.publishedAt - b.publishedAt);
  const articleWrites = [
    count,
    ...ordered.map((r) =>
      upsert.bind(feed.id, r.guidHash, r.url, r.title, r.author, r.contentHtml, r.contentHash, r.publishedAt, now, now),
    ),
    count,
  ];
  const results = await env.DB.batch(articleWrites);
  const newItems = results.at(-1).results[0].n - results[0].results[0].n;

  const serverMinS = Math.max(res.maxAgeS || 0, parsed.ttlSeconds || 0);
  // The first successful fetch says nothing about publishing frequency.
  const interval = feed.last_success_at == null
    ? Math.min(Math.max(feed.interval_s, serverMinS, MIN_INTERVAL_S), MAX_INTERVAL_S)
    : nextIntervalSeconds(feed.interval_s, { hadNewItems: newItems > 0, serverMinS });
  await runAll(env, [
    urlUpdate,
    successUpdate(env, feed, now, random, {
      interval, res,
      title: parsed.title || feed.title,
      siteUrl: parsed.siteUrl || feed.site_url,
    }),
  ]);
  return { status: "updated", newItems };
}

function successUpdate(env, feed, now, random, { interval, res, title, siteUrl }) {
  // A 304 carries no body, so the stored validators and hash are kept.
  const keep = res.status === 304;
  return env.DB.prepare(
    `UPDATE feeds SET title = ?, site_url = ?, etag = ?, last_modified = ?, body_hash = ?,
            interval_s = ?, next_fetch_at = ?, last_fetch_at = ?, last_success_at = ?,
            consecutive_failures = 0, last_status = ?, last_error = NULL
     WHERE id = ?`,
  ).bind(
    title ?? null, siteUrl ?? null,
    keep ? res.etag ?? feed.etag : res.etag,
    keep ? res.lastModified ?? feed.last_modified : res.lastModified,
    keep ? feed.body_hash : res.bodyHash,
    interval, now + jitter(interval, random), now, now, res.status, feed.id,
  );
}

async function recordFailure(env, feed, now, random, { status, error, retryAfterS }) {
  const failures = feed.consecutive_failures + 1;
  const backoff = jitter(backoffSeconds(feed.interval_s, failures), random);
  const delay = Math.min(Math.max(backoff, retryAfterS || 0), MAX_BACKOFF_S);
  await env.DB.prepare(
    `UPDATE feeds SET consecutive_failures = ?, next_fetch_at = ?, last_fetch_at = ?,
            last_status = ?, last_error = ? WHERE id = ?`,
  ).bind(failures, now + delay, now, status, String(error).slice(0, 500), feed.id).run();
  return { status: "failed", newItems: 0 };
}

/**
 * Records a fetch that never reported back, e.g. because the invocation was
 * killed by the CPU limit while parsing. Without this the feed would be
 * retried at the same rate indefinitely with no visible error.
 */
export async function recordIncompleteFetch(env, feedId, deps = {}) {
  const { now = nowSeconds(), random = Math.random } = deps;
  const feed = await env.DB.prepare("SELECT * FROM feeds WHERE id = ?").bind(feedId).first();
  if (!feed || feed.disabled_at) return;
  await recordFailure(env, feed, now, random, {
    status: null,
    error: "Fetch did not complete (the feed may be too large to process)",
  });
}

const runAll = (env, statements) => env.DB.batch(statements.filter(Boolean));

async function toArticleRow(item, now) {
  const identity = item.guid || item.url || `${item.title ?? ""}\n${item.publishedAt ?? ""}`;
  const [guidHash, contentHash] = await Promise.all([
    sha256Hex(identity),
    sha256Hex(`${item.title ?? ""}\n${item.url ?? ""}\n${item.contentHtml}`),
  ]);
  return {
    guidHash, contentHash,
    url: item.url, title: item.title, author: item.author, contentHtml: item.contentHtml,
    // Future-dated and undated items are stamped with the time first seen.
    publishedAt: item.publishedAt == null ? now : Math.min(item.publishedAt, now),
  };
}

function describeError(err) {
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return "Timed out";
  return err?.message || String(err);
}

/**
 * Conditional GET with manually followed redirects, so that every hop is
 * validated and permanent redirects can be told apart from temporary ones.
 */
async function httpGet(feed, fetchImpl, allowPrivate) {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let url = feed.url;
  let allPermanent = true;
  let permanentUrl = null;

  for (let hop = 0; ; hop++) {
    const headers = {
      "User-Agent": USER_AGENT,
      Accept: "application/rss+xml, application/atom+xml, application/feed+json, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5",
    };
    // Validators belong to the stored URL only.
    if (url === feed.url) {
      if (feed.etag) headers["If-None-Match"] = feed.etag;
      if (feed.last_modified) headers["If-Modified-Since"] = feed.last_modified;
    }
    const response = await fetchImpl(url, { headers, redirect: "manual", signal });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("Location");
      if (!location) throw new Error(`Redirect (${response.status}) without Location`);
      if (hop >= MAX_REDIRECTS) throw new Error("Too many redirects");
      const next = assertFetchableUrl(new URL(location, url).toString(), { allowPrivate });
      next.hash = "";
      url = next.toString();
      allPermanent &&= response.status === 301 || response.status === 308;
      if (allPermanent) permanentUrl = url;
      continue;
    }

    const result = {
      status: response.status,
      finalUrl: url,
      permanentUrl,
      etag: response.headers.get("ETag"),
      lastModified: response.headers.get("Last-Modified"),
      maxAgeS: parseMaxAge(response.headers.get("Cache-Control")),
      retryAfterS: parseRetryAfter(response.headers.get("Retry-After")),
    };
    if (response.status !== 200) {
      await response.body?.cancel();
      return result;
    }
    const bytes = await readCapped(response, MAX_BODY_BYTES);
    result.bodyHash = await sha256Hex(bytes);
    result.text = decodeBody(bytes, response.headers.get("Content-Type"));
    return result;
  }
}

async function readCapped(response, maxBytes) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`Feed is larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function decodeBody(bytes, contentType) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
  const charset =
    head.match(/<\?xml[^>]*encoding=["']([\w.:-]+)["']/i)?.[1] ??
    contentType?.match(/charset=["']?([\w.:-]+)/i)?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function parseMaxAge(header) {
  const m = header?.match(/max-age=(\d+)/i);
  return m ? Number(m[1]) : null;
}

function parseRetryAfter(header) {
  if (!header) return null;
  if (/^\d+$/.test(header.trim())) return Number(header.trim());
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, Math.round((at - Date.now()) / 1000)) : null;
}

