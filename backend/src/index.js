import { handleApi } from "./api.js";
import { authenticateEmail } from "./auth.js";
import { runJob } from "./status.js";
import { HttpError } from "./util.js";
import { handleAuth } from "./google.js";
import { handleDeadLetters, handleFeedBatch } from "./consumer.js";
import { enqueueDueFeeds, runMaintenance } from "./scheduler.js";

/** /profile/me: sends the signed-in user to their own profile address. */
async function profileRedirect(request, env) {
  let location = "/"; // signed out: the front page offers the sign-in
  try {
    // "@" is allowed as it is in a path, so it is not percent-encoded.
    location = `/profile/${encodeURIComponent(await authenticateEmail(request, env)).replaceAll("%40", "@")}`;
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
  }
  return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
}

const MAINTENANCE_CRON = "17 3 * * *";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/")) return handleApi(request, env);
    if (pathname.startsWith("/auth/")) return handleAuth(request, env);
    if (pathname === "/profile/me") return profileRedirect(request, env);
    // /profile/<email> is a page of the app; the app reads the address itself.
    if (/^\/profile\/[^/]+$/.test(pathname)) return env.ASSETS.fetch(new Request(new URL("/", request.url), request));
    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller, env) {
    if (controller.cron === MAINTENANCE_CRON) {
      console.log("maintenance", JSON.stringify(await runJob(env, "maintenance", () => runMaintenance(env))));
    } else {
      console.log("scheduler", JSON.stringify(await runJob(env, "scheduler", () => enqueueDueFeeds(env))));
    }
  },

  async queue(batch, env) {
    if (batch.queue.endsWith("-dlq")) await handleDeadLetters(batch, env);
    else await handleFeedBatch(batch, env);
  },
};
