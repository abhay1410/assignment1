import { openConfiguredActivityStore } from "./activity-config.ts";
import { createOutboxQueue, runActivityRelay } from "./activity-relay.ts";
import { openConfiguredDatabase } from "./database-config.ts";
import { createEmbeddingQueue } from "./embedding-queue.ts";
import { runEmbeddingWorker } from "./embedding-worker.ts";
import { createLocalEmbedder } from "./embeddings.ts";
import { createReminderQueue } from "./reminder-queue.ts";
import { runRateLimitJanitor } from "./rate-limit.ts";
import { runReminderWorker } from "./reminder-worker.ts";
import { errorRecorder, runErrorLogJanitor } from "./error-log.ts";
import { runIdempotencyJanitor } from "./idempotency.ts";
import { logger } from "./log.ts";

const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

try {
  const database = await openConfiguredDatabase();
  // Only when MONGODB_URL is set: the same switch the API uses to queue events.
  const activity = openConfiguredActivityStore();
  // Errors from every loop below also go to the error_events table (GET /admin/errors).
  const detachErrorLog = logger.addErrorSink(errorRecorder(database, logger));
  try {
    logger.info("Worker started", {
      database: database.dialect, activity_relay: activity ? "mongodb" : "off (set MONGODB_URL to turn it on)",
    });
    // Loops sharing one process: reminders, turning task text into vectors, and the activity outbox.
    await Promise.all([
      runReminderWorker(createReminderQueue(database), shutdown.signal),
      runEmbeddingWorker(createEmbeddingQueue(database), createLocalEmbedder(), shutdown.signal),
      activity && runActivityRelay(createOutboxQueue(database), activity.store, shutdown.signal),
      runRateLimitJanitor(database, shutdown.signal),
      runErrorLogJanitor(database, shutdown.signal),
      runIdempotencyJanitor(database, shutdown.signal),
    ]);
  } finally {
    detachErrorLog();
    await database.close();
    await activity?.close();
  }
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}
