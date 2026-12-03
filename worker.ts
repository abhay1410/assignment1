import { openConfiguredDatabase } from "./database-config.ts";
import { createReminderQueue } from "./reminder-queue.ts";
import { runReminderWorker } from "./reminder-worker.ts";

const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

try {
  const database = await openConfiguredDatabase();
  try {
    console.info(`Reminder worker polling ${database.dialect === "postgres" ? "PostgreSQL" : "SQLite"}.`);
    await runReminderWorker(createReminderQueue(database), shutdown.signal);
  } finally {
    await database.close();
  }
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}
