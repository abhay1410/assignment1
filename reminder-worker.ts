import { setTimeout as delay } from "node:timers/promises";
import type { createReminderQueue } from "./reminder-queue.ts";
import { logger } from "./log.ts";

type ReminderQueue = ReturnType<typeof createReminderQueue>;
type WorkerLog = Pick<typeof logger, "info" | "error">;

export async function processNextReminder(queue: ReminderQueue, log: WorkerLog = logger) {
  const claim = await queue.claim();
  if (!claim) return false;

  let delivered: boolean;
  try {
    delivered = await queue.deliver(claim);
  } catch (error) {
    const failure = await queue.fail(claim, error);
    if (failure?.retryAt) {
      log.error("Reminder delivery failed; will retry", { job_id: claim.id, task_id: claim.taskId, attempts: failure.attempts, retry_at: failure.retryAt, error });
    } else if (failure) {
      log.error("Reminder job is dead after its last attempt", { job_id: claim.id, task_id: claim.taskId, attempts: failure.attempts, error });
    } else {
      log.error("Could not record a reminder delivery failure", { job_id: claim.id, error });
    }
    return true;
  }

  if (delivered) log.info("Delivered a reminder", { job_id: claim.id, task_id: claim.taskId });
  await queue.complete(claim);
  return true;
}

export async function runReminderWorker(queue: ReminderQueue, signal: AbortSignal, log: WorkerLog = logger) {
  while (!signal.aborted) {
    try {
      if (await processNextReminder(queue, log)) continue;
    } catch (error) {
      log.error("Could not process the reminder queue", { error });
    }
    try {
      await delay(1_000, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
