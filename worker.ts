import { setTimeout as delay } from "node:timers/promises";
import { openConfiguredDatabase } from "./database-config.ts";
import { createReminderQueue } from "./reminder-queue.ts";

const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

const database = await openConfiguredDatabase();
const reminders = createReminderQueue(database);
console.info(`Reminder worker polling ${database.dialect === "postgres" ? "PostgreSQL" : "SQLite"}.`);

try {
  while (!shutdown.signal.aborted) {
    try {
      const claim = await reminders.claim();
      if (claim) {
        if (await reminders.deliver(claim)) {
          console.info(`Delivered reminder job ${claim.id} for task ${claim.taskId}.`);
        }
        await reminders.complete(claim);
        continue;
      }
    } catch (error) {
      console.error("Could not process the reminder queue.", error);
    }
    try {
      await delay(1_000, undefined, { signal: shutdown.signal });
    } catch (error) {
      if (!shutdown.signal.aborted) throw error;
    }
  }
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  await database.close();
}
