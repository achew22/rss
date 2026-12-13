import { HttpError } from "./util.js";

const MAX_URL_LENGTH = 2000;

function isPrivateHost(host) {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host.includes(":") || host.startsWith("[")) return true; // IPv6 literal
  if (/^\d+$/.test(host) || /^0x/i.test(host)) return true; // integer-form IPv4
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Validates a URL the fetcher is allowed to request. Used for both
 * user-supplied feed URLs and every redirect hop.
 */
export function assertFetchableUrl(input, { allowPrivate = false } = {}) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new HttpError(400, "invalid_url", "Not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpError(400, "invalid_url", "Feed URL must be http or https");
  }
  if (url.username || url.password) {
    throw new HttpError(400, "invalid_url", "Feed URL must not contain credentials");
  }
  if (!allowPrivate && isPrivateHost(url.hostname.toLowerCase())) {
    throw new HttpError(400, "invalid_url", "Feed URL host is not allowed");
  }
  return url;
}

/**
 * Canonical form used as the dedup key in feeds.url, so that two users
 * subscribing to the same feed share one row and one fetch.
 */
export function normalizeFeedUrl(input, opts) {
  if (typeof input !== "string" || input.length > MAX_URL_LENGTH) {
    throw new HttpError(400, "invalid_url", "Not a valid URL");
  }
  const trimmed = input.trim();
  const url = assertFetchableUrl(/^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`, opts);
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  return { url: url.toString(), host: url.host };
}
