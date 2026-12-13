import { fetchFeed, recordIncompleteFetch } from "./fetcher.js";

const RETRY_DELAY_S = 60;

/**
 * Queue consumer. Feeds on the same host are fetched one after another;
 * different hosts run concurrently. A message is retried only when storage
 * failed: fetch and parse failures are recorded on the feed and acked.
 */
export async function handleFeedBatch(batch, env, deps = {}) {
  const byHost = new Map();
  for (const message of batch.messages) {
    const feedId = message.body?.feedId;
    if (!Number.isInteger(feedId)) {
      message.ack();
      continue;
    }
    const row = await env.DB.prepare("SELECT host FROM feeds WHERE id = ?").bind(feedId).first();
    if (!row) {
      message.ack();
      continue;
    }
    if (!byHost.has(row.host)) byHost.set(row.host, []);
    byHost.get(row.host).push(message);
  }

  await Promise.all(
    [...byHost.values()].map(async (messages) => {
      for (const message of messages) {
        try {
          await fetchFeed(env, message.body.feedId, deps);
          message.ack();
        } catch (err) {
          console.error("fetchFeed failed", message.body.feedId, err);
          message.retry({ delaySeconds: RETRY_DELAY_S });
        }
      }
    }),
  );
}

/** Dead-letter consumer: marks the feeds whose fetch messages were given up on. */
export async function handleDeadLetters(batch, env, deps = {}) {
  for (const message of batch.messages) {
    try {
      const feedId = message.body?.feedId;
      if (Number.isInteger(feedId)) await recordIncompleteFetch(env, feedId, deps);
      message.ack();
    } catch (err) {
      console.error("dead letter handling failed", err);
      message.retry({ delaySeconds: RETRY_DELAY_S });
    }
  }
}
