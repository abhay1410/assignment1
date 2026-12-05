import { openConfiguredDatabase } from "./database-config.ts";
import { createEmbeddingQueue } from "./embedding-queue.ts";
import { runEmbeddingWorker } from "./embedding-worker.ts";
import { createLocalEmbedder } from "./embeddings.ts";
import { createReminderQueue } from "./reminder-queue.ts";
import { runReminderWorker } from "./reminder-worker.ts";

const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

try {
  const database = await openConfiguredDatabase();
  try {
    console.info(`Worker polling ${database.dialect === "postgres" ? "PostgreSQL" : "SQLite"} for reminders and embeddings.`);
    // Two loops share one process: reminders, and turning task text into vectors.
    await Promise.all([
      runReminderWorker(createReminderQueue(database), shutdown.signal),
      runEmbeddingWorker(createEmbeddingQueue(database), createLocalEmbedder(), shutdown.signal),
    ]);
  } finally {
    await database.close();
  }
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}
