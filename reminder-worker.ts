import { setTimeout as delay } from "node:timers/promises";
import type { createReminderQueue } from "./reminder-queue.ts";

type ReminderQueue = ReturnType<typeof createReminderQueue>;
type WorkerLog = Pick<Console, "info" | "error">;

export async function processNextReminder(queue: ReminderQueue, log: WorkerLog = console) {
  const claim = await queue.claim();
  if (!claim) return false;

  let delivered: boolean;
  try {
    delivered = await queue.deliver(claim);
  } catch (error) {
    const failure = await queue.fail(claim, error);
    if (failure?.retryAt) {
      log.error(`Reminder job ${claim.id} failed on attempt ${failure.attempts}. Retry at ${failure.retryAt}.`);
    } else if (failure) {
      log.error(`Reminder job ${claim.id} is dead after ${failure.attempts} failed attempts.`);
    } else {
      log.error(`Reminder job ${claim.id} could not record a delivery failure.`);
    }
    return true;
  }

  if (delivered) log.info(`Delivered reminder job ${claim.id} for task ${claim.taskId}.`);
  await queue.complete(claim);
  return true;
}

export async function runReminderWorker(queue: ReminderQueue, signal: AbortSignal, log: WorkerLog = console) {
  while (!signal.aborted) {
    try {
      if (await processNextReminder(queue, log)) continue;
    } catch (error) {
      log.error("Could not process the reminder queue.", error);
    }
    try {
      await delay(1_000, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
