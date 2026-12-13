import { handleApi } from "./api.js";
import { handleAuth } from "./google.js";
import { handleDeadLetters, handleFeedBatch } from "./consumer.js";
import { enqueueDueFeeds, runMaintenance } from "./scheduler.js";

const MAINTENANCE_CRON = "17 3 * * *";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/")) return handleApi(request, env);
    if (pathname.startsWith("/auth/")) return handleAuth(request, env);
    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller, env) {
    if (controller.cron === MAINTENANCE_CRON) {
      console.log("maintenance", JSON.stringify(await runMaintenance(env)));
    } else {
      console.log("scheduler", JSON.stringify(await enqueueDueFeeds(env)));
    }
  },

  async queue(batch, env) {
    if (batch.queue.endsWith("-dlq")) await handleDeadLetters(batch, env);
    else await handleFeedBatch(batch, env);
  },
};
