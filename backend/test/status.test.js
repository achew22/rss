import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleApi } from "../src/api.js";
import { handleDeadLetters, handleFeedBatch } from "../src/consumer.js";
import { enqueueDueFeeds, runMaintenance } from "../src/scheduler.js";
import { runJob, systemStatus } from "../src/status.js";
import { fakeQueue, makeFeed, makeUser, NOW, subscribeRow, testEnv } from "./helpers.js";

const message = (feedId) => ({ body: { feedId }, acked: false, retried: false, ack() { this.acked = true; }, retry() { this.retried = true; } });
const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>
  <item><guid>1</guid><title>One</title><link>https://example.com/1</link></item></channel></rss>`;

describe("system status", () => {
  it("records cron runs, including failed ones, and reports whether each job is on time", async () => {
    const e = testEnv();
    expect(await runJob(e, "scheduler", () => enqueueDueFeeds(e, NOW), NOW)).toEqual({ due: 0, enqueued: 0 });
    let status = await systemStatus(e, NOW + 60);
    const [scheduler, maintenance] = status.jobs;
    expect(scheduler).toMatchObject({ job: "scheduler", state: "ok", last: { startedAt: NOW, ok: true, detail: { due: 0, enqueued: 0 } } });
    expect(maintenance).toMatchObject({ job: "maintenance", state: "never", last: null });

    // Two missed ticks: late.
    expect((await systemStatus(e, NOW + 800)).jobs[0].state).toBe("late");

    await expect(runJob(e, "scheduler", () => { throw new Error("D1 is down"); }, NOW + 900)).rejects.toThrow("D1 is down");
    status = await systemStatus(e, NOW + 901);
    expect(status.jobs[0]).toMatchObject({ state: "failing", last: { ok: false, detail: { error: "D1 is down" } } });
    expect(status.jobs[0].runs).toHaveLength(2);
  });

  it("counts what was enqueued and what the consumers did with it", async () => {
    const user = await makeUser();
    const good = await makeFeed("https://good.example.com/feed", { next_fetch_at: NOW - 10 });
    const bad = await makeFeed("https://bad.example.com/feed", { next_fetch_at: NOW - 10 });
    const lost = await makeFeed("https://lost.example.com/feed", { next_fetch_at: NOW - 10 });
    for (const f of [good, bad, lost]) await subscribeRow(user.id, f.id);
    const e = testEnv({ ALLOW_PRIVATE_HOSTS: "true" });

    await enqueueDueFeeds(e, NOW);
    expect((await systemStatus(e, NOW)).queue).toMatchObject({ waiting: 3, last24h: { enqueued: 3, processed: 0 } });

    const fetchImpl = async (url) => String(url).includes("good")
      ? new Response(rss, { headers: { "Content-Type": "application/rss+xml" } })
      : new Response("nope", { status: 500 });
    await handleFeedBatch({ messages: [message(good.id), message(bad.id)] }, e, { fetchImpl, now: NOW + 5 });
    await handleDeadLetters({ messages: [message(lost.id)] }, e, { now: NOW + 5 });

    const { queue, feeds } = await systemStatus(e, NOW + 10);
    expect(queue.last24h).toMatchObject({ enqueued: 3, processed: 2, updated: 1, failed: 1, deadLettered: 1, newArticles: 1 });
    expect(queue).toMatchObject({ waiting: 0, state: "errors" });
    expect(queue.hours).toHaveLength(1);
    expect(feeds).toMatchObject({ total: 3, broken: 2, due: 0, overdue: 0, lastFetchAt: NOW + 5 });
  });

  it("reports the queue as stalled when feeds stay overdue and nothing is fetched", async () => {
    const user = await makeUser();
    const feed = await makeFeed("https://a.example.com/feed", { next_fetch_at: NOW - 3600, last_fetch_at: NOW - 7200 });
    await subscribeRow(user.id, feed.id);
    const e = testEnv();
    await env.DB.prepare("INSERT INTO queue_stats (hour, enqueued) VALUES (?, 1)").bind(NOW - (NOW % 3600)).run();
    expect((await systemStatus(e, NOW)).queue.state).toBe("stalled");
  });

  it("is admin-only and old records are pruned by maintenance", async () => {
    const call = (email) => handleApi(new Request("https://rss.example.com/api/admin/system"),
      { ...env, FEED_QUEUE: fakeQueue(), DEV_USER_EMAIL: email, ADMIN_EMAIL: "owner@example.com" }, { now: NOW });
    const ok = await call("owner@example.com");
    expect(ok.status).toBe(200);
    expect(Object.keys(await ok.json())).toEqual(["now", "jobs", "queue", "feeds"]);
    expect((await call("member@example.com")).status).toBe(403);

    const e = testEnv();
    await runJob(e, "scheduler", async () => ({}), NOW - 8 * 86400);
    await env.DB.prepare("INSERT INTO queue_stats (hour, enqueued) VALUES (?, 1)").bind(NOW - 8 * 86400).run();
    await runMaintenance(e, NOW);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM job_runs").first()).n).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM queue_stats").first()).n).toBe(0);
  });
});
