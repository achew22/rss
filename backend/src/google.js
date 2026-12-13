import { resolveUser, verifyJwt } from "./auth.js";
import { HttpError, nowSeconds, sha256Hex } from "./util.js";

/**
 * "Sign in with Google": OpenID Connect authorization-code flow with PKCE,
 * then a server-side session.
 *
 *   GET  /auth/login     redirects to Google
 *   GET  /auth/callback  Google redirects back here; starts the session
 *   POST /auth/logout    ends the session
 *
 * Enabled when GOOGLE_CLIENT_ID and the GOOGLE_CLIENT_SECRET secret are set.
 */

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

export const SESSION_TTL_S = 30 * 86400;
const LOGIN_TTL_S = 600;
// The __Host- prefix makes the browser refuse the cookie unless it is Secure,
// has Path=/ and no Domain, so another subdomain cannot set or shadow it.
const SESSION_COOKIE = "__Host-session";
const LOGIN_COOKIE = "__Host-signin";

export const googleEnabled = (env) => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomToken = (bytes = 32) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));
const sha256B64url = async (text) => b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

function readCookie(request, name) {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

const cookie = (name, value, maxAge) => `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

function redirect(location, cookies = []) {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
}

/** Back to the app with a reason the page can show. No session is started. */
const failed = (reason) => redirect(`/?signin=${reason}`, [cookie(LOGIN_COOKIE, "", 0)]);

async function login(request, env) {
  const state = randomToken(16);
  const nonce = randomToken(16);
  const verifier = randomToken(32);
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${new URL(request.url).origin}/auth/callback`,
    response_type: "code",
    scope: "openid email",
    state,
    nonce,
    code_challenge: await sha256B64url(verifier),
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  // The three values come back to the callback in a cookie only this browser
  // holds; a callback started by anyone else has no matching state.
  return redirect(`${AUTHORIZE_URL}?${params}`, [cookie(LOGIN_COOKIE, `${state}.${nonce}.${verifier}`, LOGIN_TTL_S)]);
}

async function callback(request, env, { fetchImpl = fetch, now = nowSeconds() } = {}) {
  const url = new URL(request.url);
  const [state, nonce, verifier] = (readCookie(request, LOGIN_COOKIE) ?? "").split(".");
  const code = url.searchParams.get("code");
  if (!state || !verifier || !code || url.searchParams.get("state") !== state) return failed("failed");

  let claims;
  try {
    const res = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${url.origin}/auth/callback`,
        code_verifier: verifier,
      }),
    });
    if (!res.ok) throw new Error(`token endpoint answered ${res.status}`);
    const { id_token: idToken } = await res.json();
    if (typeof idToken !== "string") throw new Error("no id_token in the token response");
    claims = await verifyJwt(idToken, { jwksUrl: JWKS_URL, issuers: ISSUERS, audience: env.GOOGLE_CLIENT_ID, fetchImpl, now });
    if (claims.nonce !== nonce) throw new Error("nonce mismatch");
  } catch (err) {
    console.error("google sign-in failed", err);
    return failed("failed");
  }
  // Google marks addresses it has not confirmed; such a claim could name
  // someone else's mailbox.
  if (claims.email_verified !== true || typeof claims.email !== "string" || !claims.email) return failed("unverified");

  let user;
  try {
    user = await resolveUser(env, claims.email.toLowerCase(), now);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return failed(err.code === "account_disabled" ? "disabled" : err.code === "signups_closed" ? "closed" : "failed");
  }

  const token = randomToken(32);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?").bind(user.id, now),
    env.DB.prepare("INSERT INTO sessions (id_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256Hex(token), user.id, now, now + SESSION_TTL_S),
  ]);
  return redirect("/", [cookie(SESSION_COOKIE, token, SESSION_TTL_S), cookie(LOGIN_COOKIE, "", 0)]);
}

async function logout(request, env) {
  // Same rule as the API: a cookie-authenticated write must come from this site.
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return new Response("Cross-origin requests are not allowed", { status: 403 });
  const token = readCookie(request, SESSION_COOKIE);
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(await sha256Hex(token)).run();
  return new Response(null, { status: 204, headers: { "Set-Cookie": cookie(SESSION_COOKIE, "", 0), "Cache-Control": "no-store" } });
}

/** Email of the signed-in user, from the session cookie. */
export async function sessionEmail(request, env, now = nowSeconds()) {
  const token = readCookie(request, SESSION_COOKIE);
  const row = token && await env.DB.prepare(
    `SELECT u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND s.expires_at > ?`,
  ).bind(await sha256Hex(token), now).first();
  if (!row) throw new HttpError(401, "unauthenticated", "Sign in to continue");
  return row.email;
}

export async function handleAuth(request, env, deps = {}) {
  const { pathname } = new URL(request.url);
  if (!googleEnabled(env)) return new Response("Sign in with Google is not configured", { status: 404 });
  if (pathname === "/auth/login" && request.method === "GET") return login(request, env);
  if (pathname === "/auth/callback" && request.method === "GET") return callback(request, env, deps);
  if (pathname === "/auth/logout" && request.method === "POST") return logout(request, env);
  return new Response("Not found", { status: 404 });
}
