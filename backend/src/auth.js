import { googleEnabled, sessionEmail } from "./google.js";
import { HttpError, nowSeconds } from "./util.js";

const JWKS_TTL_S = 3600;
const CLOCK_SKEW_S = 60;
const jwksCache = new Map(); // JWKS URL -> { keys: Map<kid, CryptoKey>, fetchedAt }

const b64urlToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const b64urlToJson = (s) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

async function loadKeys(jwksUrl, fetchImpl) {
  const res = await fetchImpl(jwksUrl);
  if (!res.ok) throw new Error(`Signing keys request failed: ${res.status}`);
  const { keys = [] } = await res.json();
  const map = new Map();
  for (const jwk of keys) {
    if (jwk.kty !== "RSA" || !jwk.kid) continue;
    map.set(jwk.kid, await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  const entry = { keys: map, fetchedAt: nowSeconds() };
  jwksCache.set(jwksUrl, entry);
  return entry;
}

async function getKey(jwksUrl, kid, fetchImpl) {
  let entry = jwksCache.get(jwksUrl);
  const stale = !entry || nowSeconds() - entry.fetchedAt > JWKS_TTL_S;
  // An unknown kid forces one refetch, which covers key rotation.
  if (stale || !entry.keys.has(kid)) entry = await loadKeys(jwksUrl, fetchImpl);
  return entry.keys.get(kid) ?? null;
}

/**
 * Verifies an RS256 JWT against the issuer's published keys and returns its
 * claims. Signature, issuer, audience and validity period are checked.
 */
export async function verifyJwt(token, { jwksUrl, issuers, audience, fetchImpl = fetch, now = nowSeconds() }) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new HttpError(401, "invalid_token", "Malformed token");
  let header, claims;
  try {
    header = b64urlToJson(parts[0]);
    claims = b64urlToJson(parts[1]);
  } catch {
    throw new HttpError(401, "invalid_token", "Malformed token");
  }
  if (header.alg !== "RS256" || !header.kid) throw new HttpError(401, "invalid_token", "Unsupported token");

  const key = await getKey(jwksUrl, header.kid, fetchImpl);
  if (!key) throw new HttpError(401, "invalid_token", "Unknown signing key");
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) throw new HttpError(401, "invalid_token", "Bad signature");

  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!issuers.includes(claims.iss)) throw new HttpError(401, "invalid_token", "Wrong issuer");
  if (!audiences.includes(audience)) throw new HttpError(401, "invalid_token", "Wrong audience");
  if (typeof claims.exp !== "number" || claims.exp < now - CLOCK_SKEW_S) throw new HttpError(401, "invalid_token", "Token expired");
  if (typeof claims.nbf === "number" && claims.nbf > now + CLOCK_SKEW_S) throw new HttpError(401, "invalid_token", "Token not yet valid");
  return claims;
}

/**
 * Verifies a Cloudflare Access JWT and returns its lowercased email.
 * The token is checked here, not trusted from the edge, because the Worker
 * can be reachable on hostnames that Access does not cover.
 */
export async function verifyAccessJwt(token, { teamDomain, audience, fetchImpl, now }) {
  const claims = await verifyJwt(token, {
    jwksUrl: `https://${teamDomain}/cdn-cgi/access/certs`, issuers: [`https://${teamDomain}`], audience, fetchImpl, now,
  });
  if (typeof claims.email !== "string" || !claims.email) throw new HttpError(401, "invalid_token", "Token has no email");
  return claims.email.toLowerCase();
}

function tokenFrom(request) {
  const header = request.headers.get("Cf-Access-Jwt-Assertion");
  if (header) return header;
  const cookie = request.headers.get("Cookie")?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  return cookie?.[1] ?? null;
}

/** How callers prove who they are: "dev", "google" (session cookie) or "access". */
export function authMode(env) {
  if (env.DEV_USER_EMAIL) return "dev";
  return googleEnabled(env) ? "google" : "access";
}

/** Email of the caller. */
export async function authenticateEmail(request, env, deps = {}) {
  // Local development only: set in .dev.vars, never in wrangler.toml.
  if (env.DEV_USER_EMAIL) return env.DEV_USER_EMAIL.toLowerCase();
  // Once Google sign-in is configured it is the only way in: an Access
  // token is no longer accepted.
  if (googleEnabled(env)) return sessionEmail(request, env, deps.now);
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    throw new HttpError(500, "auth_not_configured", "Cloudflare Access is not configured");
  }
  const token = tokenFrom(request);
  if (!token) throw new HttpError(401, "unauthenticated", "Missing Cloudflare Access token");
  return verifyAccessJwt(token, { teamDomain: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_AUD, ...deps });
}

/**
 * Maps an authenticated email to a user row. Google sign-in or Access proves
 * who the caller is. Anyone they admit gets an account, but an account nobody invited
 * starts with a feed limit of 0 and can do nothing until an admin raises it.
 *
 * The admin is bootstrapped one of two ways. If ADMIN_EMAIL is set, only
 * that address becomes admin. Otherwise the first person to log in while
 * the users table is empty becomes admin.
 */
export async function resolveUser(env, email, now = nowSeconds()) {
  let user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
  if (!user && env.ADMIN_EMAIL) {
    if (email === env.ADMIN_EMAIL.toLowerCase()) {
      user = await env.DB.prepare(
        "INSERT INTO users (email, role, created_at, first_login_at) VALUES (?, 'admin', ?, ?) ON CONFLICT (email) DO UPDATE SET email = email RETURNING *",
      ).bind(email, now, now).first();
    }
  } else if (!user) {
    // The emptiness check is part of the insert, so two simultaneous first
    // logins cannot both become admin.
    user = await env.DB.prepare(
      `INSERT INTO users (email, role, created_at, first_login_at)
       SELECT ?, 'admin', ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)
       RETURNING *`,
    ).bind(email, now, now).first();
  }
  if (!user) user = await signUp(env, email, now);
  if (user.disabled_at) throw new HttpError(403, "account_disabled", "This account is disabled");
  if (!user.first_login_at) {
    await env.DB.prepare("UPDATE users SET first_login_at = ? WHERE id = ?").bind(now, user.id).run();
    user.first_login_at = now;
  }
  return user;
}

/** Accounts waiting for approval at once. Past this, new sign-ups are refused. */
export const MAX_PENDING_SIGNUPS = 200;

/** SQL condition for an account that signed itself up and has not been approved. */
export const PENDING = "role = 'member' AND invited_by IS NULL AND max_subscriptions = 0";

async function signUp(env, email, now) {
  // The cap bounds how many rows strangers can add to the users table.
  const user = await env.DB.prepare(
    `INSERT INTO users (email, role, max_subscriptions, created_at, first_login_at)
     SELECT ?1, 'member', 0, ?2, ?2
      WHERE (SELECT COUNT(*) FROM users WHERE ${PENDING} AND disabled_at IS NULL) < ${MAX_PENDING_SIGNUPS}
     ON CONFLICT (email) DO UPDATE SET email = email
     RETURNING *`,
  ).bind(email, now).first();
  if (!user) throw new HttpError(403, "signups_closed", "Too many accounts are waiting for approval. Try again later.");
  return user;
}

export function _resetJwksCacheForTests() {
  jwksCache.clear();
}
