import { getArticle, getArticleBodies, listArticles, markFeedRead, setArticleState } from "./articles.js";
import { inviteUser, listUsers, updateUser } from "./admin.js";
import { authenticateEmail, authMode, PENDING, resolveUser } from "./auth.js";
import { exportOpml, importOpml, MAX_OPML_BYTES } from "./opml.js";
import { quotaUsage } from "./quota.js";
import { systemStatus } from "./status.js";
import { listSubscriptions, requestRefresh, subscribe, unsubscribe, updateSubscription } from "./subscriptions.js";
import { HttpError } from "./util.js";

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", ...headers },
  });

async function readJson(request) {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "invalid_request", "Content-Type must be application/json");
  }
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "invalid_request", "Body must be a JSON object");
  }
  return body;
}

/** Request body as text, refused when it exceeds maxBytes. */
async function readText(request, maxBytes) {
  if (Number(request.headers.get("Content-Length")) > maxBytes) {
    throw new HttpError(413, "too_large", `File is larger than ${maxBytes} bytes`);
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new HttpError(413, "too_large", `File is larger than ${maxBytes} bytes`);
  return new TextDecoder().decode(bytes);
}

/** Access authenticates with a cookie, so cross-site writes are refused. */
function assertSameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) {
    throw new HttpError(403, "cross_origin", "Cross-origin requests are not allowed");
  }
}

const id = (s) => {
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, "not_found", "Not found");
  return n;
};

async function route(request, env, deps) {
  const { pathname } = new URL(request.url);
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") assertSameOrigin(request);

  const user = await resolveUser(env, await authenticateEmail(request, env, deps));
  const seg = pathname.split("/").filter(Boolean); // ["api", ...]

  if (seg[1] === "me" && seg.length === 2 && method === "GET") {
    const me = { id: user.id, email: user.email, role: user.role, auth: authMode(env), quota: await quotaUsage(env, user) };
    me.pendingApproval = user.role === "member" && user.invited_by == null && user.max_subscriptions === 0;
    if (user.role === "admin") {
      me.pendingUsers = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE ${PENDING} AND disabled_at IS NULL`).first()).n;
    }
    return json(me);
  }

  if (seg[1] === "subscriptions") {
    if (seg.length === 2 && method === "GET") return json({ subscriptions: await listSubscriptions(env, user) });
    if (seg.length === 2 && method === "POST") {
      const result = await subscribe(env, user, (await readJson(request)).url);
      return json(result.subscription, result.created ? 201 : 200);
    }
    if (seg.length === 3 && method === "PATCH") return json(await updateSubscription(env, user, id(seg[2]), await readJson(request)));
    if (seg.length === 3 && method === "DELETE") {
      await unsubscribe(env, user, id(seg[2]));
      return new Response(null, { status: 204 });
    }
    if (seg.length === 4 && seg[3] === "read" && method === "POST") {
      // The body is optional: without throughId the whole feed is marked read.
      const body = request.headers.get("Content-Type") ? await readJson(request) : {};
      return json(await markFeedRead(env, user, id(seg[2]), body.throughId));
    }
    if (seg.length === 4 && seg[3] === "refresh" && method === "POST") {
      const result = await requestRefresh(env, user, id(seg[2]));
      return json(result, result.queued ? 202 : 200);
    }
  }

  if (seg[1] === "opml" && seg.length === 2) {
    if (method === "GET") {
      return new Response(await exportOpml(env, user), {
        headers: {
          "Content-Type": "text/x-opml; charset=utf-8",
          "Content-Disposition": 'attachment; filename="subscriptions.opml"',
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        },
      });
    }
    if (method === "POST") return json(await importOpml(env, user, await readText(request, MAX_OPML_BYTES)));
  }

  if (seg[1] === "articles") {
    if (seg.length === 2 && method === "GET") {
      const q = new URL(request.url).searchParams;
      return json(await listArticles(env, user, {
        feedId: q.has("feed") ? id(q.get("feed")) : null,
        folder: q.get("folder"),
        unreadOnly: q.get("unread") === "1",
        starred: q.get("starred") === "1",
        cursor: q.get("cursor"),
      }));
    }
    if (seg.length === 3 && seg[2] === "bodies" && method === "GET") {
      const ids = (new URL(request.url).searchParams.get("ids") ?? "").split(",").filter(Boolean).map(id);
      return json({ articles: await getArticleBodies(env, user, ids) });
    }
    if (seg.length === 3 && method === "GET") return json(await getArticle(env, user, id(seg[2])));
    if (seg.length === 3 && method === "PATCH") return json(await setArticleState(env, user, id(seg[2]), await readJson(request)));
  }

  if (seg[1] === "admin" && seg[2] === "users") {
    if (user.role !== "admin") throw new HttpError(403, "forbidden", "Admin only");
    if (seg.length === 3 && method === "GET") return json({ users: await listUsers(env) });
    if (seg.length === 3 && method === "POST") return json(await inviteUser(env, user, await readJson(request)), 201);
    if (seg.length === 4 && method === "PATCH") return json(await updateUser(env, user, id(seg[3]), await readJson(request)));
  }

  if (seg[1] === "admin" && seg[2] === "system" && seg.length === 3 && method === "GET") {
    if (user.role !== "admin") throw new HttpError(403, "forbidden", "Admin only");
    return json(await systemStatus(env, deps.now));
  }

  throw new HttpError(404, "not_found", "Not found");
}

export async function handleApi(request, env, deps = {}) {
  try {
    return await route(request, env, deps);
  } catch (err) {
    if (err instanceof HttpError) {
      const headers = err.extra.retryAfter ? { "Retry-After": String(err.extra.retryAfter) } : {};
      // Tells the page whether to offer the sign-in button.
      const signIn = err.status === 401 && authMode(env) === "google" ? { signIn: "/auth/login" } : {};
      return json({ error: err.code, message: err.message, ...signIn, ...err.extra }, err.status, headers);
    }
    console.error("unhandled API error", err);
    return json({ error: "internal_error", message: "Internal error" }, 500);
  }
}
