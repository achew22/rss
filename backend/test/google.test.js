import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleApi } from "../src/api.js";
import { _resetJwksCacheForTests } from "../src/auth.js";
import { handleAuth, SESSION_TTL_S } from "../src/google.js";
import { runMaintenance } from "../src/scheduler.js";
import { makeUser, NOW } from "./helpers.js";

const ORIGIN = "https://rss.example.com";
const CLIENT_ID = "client-123.apps.googleusercontent.com";
const e = { ...env, DEV_USER_EMAIL: "", ADMIN_EMAIL: "", GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: "shh" };

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));

/** Stands in for Google: issues ID tokens and answers the token and key endpoints. */
async function fakeGoogle() {
  _resetJwksCacheForTests(); // every fake has its own key under the same key id
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"],
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "g1", alg: "RS256", use: "sig" };
  const google = {
    claims: {},
    tokenRequests: [],
    async idToken(nonce) {
      const head = enc({ alg: "RS256", kid: "g1", typ: "JWT" });
      const body = enc({ iss: "https://accounts.google.com", aud: CLIENT_ID, exp: NOW + 600, iat: NOW, email: "Reader@Gmail.com", email_verified: true, nonce, ...google.claims });
      const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
      return `${head}.${body}.${b64url(sig)}`;
    },
    nonce: null,
    fetchImpl: async (url, init) => {
      if (url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] });
      expect(url).toBe("https://oauth2.googleapis.com/token");
      const form = new URLSearchParams(init.body);
      google.tokenRequests.push(Object.fromEntries(form));
      return Response.json({ id_token: await google.idToken(google.nonce) });
    },
  };
  return google;
}

const cookiesOf = (res) => Object.fromEntries(res.headers.getSetCookie().map((c) => {
  const [pair] = c.split(";");
  const at = pair.indexOf("=");
  return [pair.slice(0, at), { value: pair.slice(at + 1), raw: c }];
}));

/** Runs /auth/login then /auth/callback and returns both responses. */
async function signIn(google, { tamperState = false } = {}) {
  const login = await handleAuth(new Request(`${ORIGIN}/auth/login`), e);
  const to = new URL(login.headers.get("Location"));
  const signin = cookiesOf(login)["__Host-signin"];
  google.nonce = to.searchParams.get("nonce");
  const state = tamperState ? "someone-elses-state" : to.searchParams.get("state");
  const callback = await handleAuth(new Request(`${ORIGIN}/auth/callback?code=abc&state=${state}`, {
    headers: { Cookie: `__Host-signin=${signin.value}` },
  }), e, { fetchImpl: google.fetchImpl, now: NOW });
  return { login, to, signin, callback };
}

const me = (cookie, now = NOW) =>
  handleApi(new Request(`${ORIGIN}/api/me`, { headers: cookie ? { Cookie: cookie } : {} }), e, { now });

describe("sign in with Google", () => {
  beforeEach(() => _resetJwksCacheForTests());

  it("redirects to Google with PKCE, state and nonce, and keeps them in a locked-down cookie", async () => {
    const { login, to, signin } = await signIn(await fakeGoogle());
    expect(login.status).toBe(302);
    expect(to.origin + to.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(to.searchParams)).toMatchObject({
      client_id: CLIENT_ID, redirect_uri: `${ORIGIN}/auth/callback`, response_type: "code", scope: "openid email", code_challenge_method: "S256",
    });
    expect(signin.raw).toMatch(/HttpOnly/);
    expect(signin.raw).toMatch(/Secure/);
    expect(signin.raw).toMatch(/SameSite=Lax/);
    expect(signin.value.split(".")[0]).toBe(to.searchParams.get("state"));
  });

  it("starts a session for a verified Google account and the API accepts its cookie", async () => {
    const google = await fakeGoogle();
    const { callback, signin } = await signIn(google);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/");
    expect(google.tokenRequests[0]).toMatchObject({ grant_type: "authorization_code", code: "abc", client_secret: "shh", code_verifier: signin.value.split(".")[2] });

    const session = cookiesOf(callback)["__Host-session"];
    expect(session.raw).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    expect(session.raw).toContain(`Max-Age=${SESSION_TTL_S}`);
    // Only a hash of the token is stored.
    const rows = (await env.DB.prepare("SELECT id_hash FROM sessions").all()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0].id_hash).not.toBe(session.value);

    const res = await me(`__Host-session=${session.value}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ email: "reader@gmail.com", role: "admin", auth: "google" }); // first login
  });

  it("refuses API calls without a session, with a made-up one, and after it expires", async () => {
    const none = await me(null);
    expect(none.status).toBe(401);
    expect(await none.json()).toMatchObject({ error: "unauthenticated", signIn: "/auth/login" });
    expect((await me("__Host-session=made-up")).status).toBe(401);

    const { callback } = await signIn(await fakeGoogle());
    const value = cookiesOf(callback)["__Host-session"].value;
    expect((await me(`__Host-session=${value}`, NOW + SESSION_TTL_S - 1)).status).toBe(200);
    expect((await me(`__Host-session=${value}`, NOW + SESSION_TTL_S + 1)).status).toBe(401);
    await runMaintenance(e, NOW + SESSION_TTL_S + 1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first()).n).toBe(0);
  });

  it("does not accept a Cloudflare Access token once Google sign-in is on", async () => {
    const res = await handleApi(new Request(`${ORIGIN}/api/me`, { headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } }), e);
    expect(res.status).toBe(401);
  });

  it("starts no session when the state does not match, the address is unverified, or the token is for another app", async () => {
    const expectFailure = async (google, opts, reason) => {
      const { callback } = await signIn(google, opts);
      expect(callback.headers.get("Location")).toBe(`/?signin=${reason}`);
      expect(cookiesOf(callback)["__Host-session"]).toBeUndefined();
    };
    await expectFailure(await fakeGoogle(), { tamperState: true }, "failed");
    const unverified = await fakeGoogle();
    unverified.claims = { email_verified: false };
    await expectFailure(unverified, {}, "unverified");
    const otherApp = await fakeGoogle();
    otherApp.claims = { aud: "another-client" };
    await expectFailure(otherApp, {}, "failed");
    const replayed = await fakeGoogle();
    replayed.claims = { nonce: "from-an-earlier-login" };
    await expectFailure(replayed, {}, "failed");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first()).n).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first()).n).toBe(0);
  });

  it("gives a second person a zero-limit account and refuses a disabled one", async () => {
    await makeUser("owner@example.com", { role: "admin" });
    const { callback } = await signIn(await fakeGoogle());
    const res = await me(`__Host-session=${cookiesOf(callback)["__Host-session"].value}`);
    expect(await res.json()).toMatchObject({ role: "member", pendingApproval: true });

    await env.DB.prepare("UPDATE users SET disabled_at = ? WHERE email = 'reader@gmail.com'").bind(NOW).run();
    expect((await me(`__Host-session=${cookiesOf(callback)["__Host-session"].value}`)).status).toBe(403); // existing session stops working
    expect((await signIn(await fakeGoogle())).callback.headers.get("Location")).toBe("/?signin=disabled");
  });

  it("logs out by deleting the session, and only for same-origin requests", async () => {
    const { callback } = await signIn(await fakeGoogle());
    const value = cookiesOf(callback)["__Host-session"].value;
    const logout = (origin) => handleAuth(new Request(`${ORIGIN}/auth/logout`, { method: "POST", headers: { Cookie: `__Host-session=${value}`, Origin: origin } }), e);
    expect((await logout("https://evil.example")).status).toBe(403);
    expect((await me(`__Host-session=${value}`)).status).toBe(200);
    const out = await logout(ORIGIN);
    expect(out.status).toBe(204);
    expect(cookiesOf(out)["__Host-session"].raw).toContain("Max-Age=0");
    expect((await me(`__Host-session=${value}`)).status).toBe(401);
  });

  it("is switched off without credentials", async () => {
    const off = { ...e, GOOGLE_CLIENT_SECRET: "" };
    expect((await handleAuth(new Request(`${ORIGIN}/auth/login`), off)).status).toBe(404);
  });
});
