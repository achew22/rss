import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { _resetJwksCacheForTests, authenticateEmail, resolveUser, verifyAccessJwt } from "../src/auth.js";
import { makeUser, NOW } from "./helpers.js";

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-tag-123";
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));

async function makeIssuer(kid = "k1") {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"],
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid, alg: "RS256", use: "sig" };
  let certFetches = 0;
  return {
    get certFetches() { return certFetches; },
    fetchImpl: async (url) => {
      expect(url).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
      certFetches++;
      return Response.json({ keys: [jwk] });
    },
    async sign(claims = {}, header = {}) {
      const head = enc({ alg: "RS256", kid, typ: "JWT", ...header });
      const body = enc({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW + 600, iat: NOW, email: "User@Example.com", ...claims });
      const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
      return `${head}.${body}.${b64url(sig)}`;
    },
  };
}

const opts = (issuer) => ({ teamDomain: TEAM, audience: AUD, fetchImpl: issuer.fetchImpl, now: NOW });
const rejects = (promise, code) => expect(promise).rejects.toMatchObject({ status: 401, code });

describe("verifyAccessJwt", () => {
  beforeEach(() => _resetJwksCacheForTests());

  it("accepts a valid token, lowercases the email and caches the keys", async () => {
    const issuer = await makeIssuer();
    expect(await verifyAccessJwt(await issuer.sign(), opts(issuer))).toBe("user@example.com");
    await verifyAccessJwt(await issuer.sign(), opts(issuer));
    expect(issuer.certFetches).toBe(1);
  });

  it("rejects wrong audience, wrong issuer, expired tokens and tokens without email", async () => {
    const issuer = await makeIssuer();
    await rejects(verifyAccessJwt(await issuer.sign({ aud: ["other-app"] }), opts(issuer)), "invalid_token");
    await rejects(verifyAccessJwt(await issuer.sign({ iss: "https://evil.cloudflareaccess.com" }), opts(issuer)), "invalid_token");
    await rejects(verifyAccessJwt(await issuer.sign({ exp: NOW - 600 }), opts(issuer)), "invalid_token");
    await rejects(verifyAccessJwt(await issuer.sign({ email: undefined }), opts(issuer)), "invalid_token");
  });

  it("rejects a token signed by a different key, a tampered payload, alg=none and garbage", async () => {
    const issuer = await makeIssuer();
    const attacker = await makeIssuer(); // same kid, different key
    await rejects(verifyAccessJwt(await attacker.sign(), opts(issuer)), "invalid_token");

    const [h, , s] = (await issuer.sign()).split(".");
    const forged = enc({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW + 600, email: "admin@example.com" });
    await rejects(verifyAccessJwt(`${h}.${forged}.${s}`, opts(issuer)), "invalid_token");
    await rejects(verifyAccessJwt(`${enc({ alg: "none", kid: "k1" })}.${forged}.`, opts(issuer)), "invalid_token");
    await rejects(verifyAccessJwt("not-a-jwt", opts(issuer)), "invalid_token");
    await rejects(verifyAccessJwt(await issuer.sign({}, { kid: "unknown" }), opts(issuer)), "invalid_token");
  });
});

describe("authenticateEmail", () => {
  beforeEach(() => _resetJwksCacheForTests());
  const accessEnv = { ...env, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, DEV_USER_EMAIL: undefined };

  it("reads the token from the header or the cookie", async () => {
    const issuer = await makeIssuer();
    const token = await issuer.sign();
    const viaHeader = new Request("https://rss.example.com/api/me", { headers: { "Cf-Access-Jwt-Assertion": token } });
    const viaCookie = new Request("https://rss.example.com/api/me", { headers: { Cookie: `other=1; CF_Authorization=${token}` } });
    expect(await authenticateEmail(viaHeader, accessEnv, { fetchImpl: issuer.fetchImpl, now: NOW })).toBe("user@example.com");
    expect(await authenticateEmail(viaCookie, accessEnv, { fetchImpl: issuer.fetchImpl, now: NOW })).toBe("user@example.com");
  });

  it("fails closed without a token or without configuration", async () => {
    const request = new Request("https://rss.example.com/api/me", { headers: { "Cf-Access-Authenticated-User-Email": "admin@example.com" } });
    await expect(authenticateEmail(request, accessEnv)).rejects.toMatchObject({ status: 401, code: "unauthenticated" });
    await expect(authenticateEmail(request, { ...accessEnv, ACCESS_AUD: "" })).rejects.toMatchObject({ status: 500, code: "auth_not_configured" });
  });
});

describe("resolveUser", () => {
  const e = { ...env, ADMIN_EMAIL: "Owner@Example.com" };

  it("provisions the configured admin on first login", async () => {
    const user = await resolveUser(e, "owner@example.com", NOW);
    expect(user).toMatchObject({ email: "owner@example.com", role: "admin", first_login_at: NOW });
    expect((await resolveUser(e, "owner@example.com", NOW + 1)).id).toBe(user.id);
  });

  it("without ADMIN_EMAIL, makes the first login the admin and refuses later strangers", async () => {
    const open = { ...env, ADMIN_EMAIL: "" };
    expect(await resolveUser(open, "first@example.com", NOW)).toMatchObject({ role: "admin", first_login_at: NOW });
    await expect(resolveUser(open, "second@example.com", NOW)).rejects.toMatchObject({ code: "not_invited" });
    expect((await resolveUser(open, "first@example.com", NOW + 1)).role).toBe("admin");
  });

  it("gives admin to only one of several simultaneous first logins", async () => {
    const open = { ...env, ADMIN_EMAIL: "" };
    const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => resolveUser(open, `u${i}@example.com`, NOW)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
    expect(n).toBe(1);
  });

  it("with ADMIN_EMAIL set, does not make a different first login the admin", async () => {
    await expect(resolveUser(e, "stranger@example.com", NOW)).rejects.toMatchObject({ code: "not_invited" });
  });

  it("admits invited users, records first login, and refuses everyone else", async () => {
    const invited = await makeUser("friend@example.com");
    expect(await resolveUser(e, "friend@example.com", NOW + 5)).toMatchObject({ id: invited.id, role: "member", first_login_at: NOW + 5 });
    await expect(resolveUser(e, "stranger@example.com", NOW)).rejects.toMatchObject({ status: 403, code: "not_invited" });
    await makeUser("gone@example.com", { disabled_at: NOW });
    await expect(resolveUser(e, "gone@example.com", NOW)).rejects.toMatchObject({ status: 403, code: "account_disabled" });
  });
});
