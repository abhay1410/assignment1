import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { activityRetentionSeconds, withinTimeout, type ActivityInput, type ActivityStore } from "./activity.ts";
import type { TaskDatabase } from "./database.ts";
import { logger } from "./log.ts";

// ---- The relay: outbox rows → MongoDB ---------------------------------------------
// Same steps as the Day 7 reminder queue:
//   claim    take the oldest waiting row and hold it for a minute (a claim token says it is ours)
//   copy     insert it into MongoDB; a repeat copy is ignored (see outboxDocumentId)
//   complete mark it done
//   fail     put it back with a growing wait before the next try
// If the worker dies mid-way, its claim runs out after a minute and another pass takes the row.
//
// One difference from reminders: an event is never given up on. A reminder that fails 5 times
// is "dead" because it is too late to be useful. An event is just as correct an hour later, and
// dropping it is exactly the bug the outbox exists to fix. So the wait grows, but stops at
// 5 minutes, and the row keeps trying until MongoDB is back.

export type OutboxClaim = { id: number; token: string; attempts: number; at: Date; event: ActivityInput };

const claimDurationMs = 60_000;
const retryBaseMs = 5_000;
export const maxRetryWaitMs = 5 * 60_000;
/** Copied rows are kept a day, to look at when something seems off, then deleted. */
const keepDoneMs = 24 * 60 * 60_000;
/** MongoDB deletes events after 30 days (TTL). A row still waiting by then is not worth copying. */
const keepWaitingMs = activityRetentionSeconds * 1000;
const currentClaim = "id = $1 AND claim_token = $2 AND status = 'running'";

export function createOutboxQueue(database: TaskDatabase, now = Date.now) {
  const claimLock = database.dialect === "postgres" ? "FOR UPDATE SKIP LOCKED" : "";
  const iso = (ms: number) => new Date(ms).toISOString();

  return {
    async claim(): Promise<OutboxClaim | undefined> {
      const timestamp = now();
      const token = randomUUID();
      // Oldest first, so events reach MongoDB roughly in the order they happened.
      // SKIP LOCKED: two workers never wait for, or take, the same row.
      const [[row]] = await database.transaction([{
        sql: `UPDATE activity_outbox SET status = 'running', claim_token = $2, claimed_until = $3
          WHERE id = (
            SELECT id FROM activity_outbox
            WHERE (status IN ('pending', 'failed') AND run_at <= $1)
               OR (status = 'running' AND claimed_until <= $1)
            ORDER BY run_at, id LIMIT 1 ${claimLock}
          ) RETURNING id, attempts, created_at, event`,
        values: [iso(timestamp), token, iso(timestamp + claimDurationMs)],
      }]);
      if (!row) return;
      return {
        id: Number(row.id),
        token,
        attempts: Number(row.attempts),
        at: new Date(String(row.created_at)),
        event: JSON.parse(String(row.event)) as ActivityInput,
      };
    },

    async complete(claim: OutboxClaim) {
      await database.query(
        `UPDATE activity_outbox SET status = 'done', claim_token = NULL, claimed_until = NULL WHERE ${currentClaim}`,
        [claim.id, claim.token],
      );
    },

    async fail(claim: OutboxClaim, error: unknown) {
      const attempts = claim.attempts + 1;
      // 10 s, 20 s, 40 s, 80 s, 160 s, then every 5 minutes.
      const waitMs = Math.min(2 ** attempts * retryBaseMs, maxRetryWaitMs);
      const retryAt = iso(now() + waitMs);
      const message = (error instanceof Error ? error.message : String(error)).replaceAll("\0", "�").slice(0, 500);
      const [row] = await database.query(
        `UPDATE activity_outbox SET status = 'failed', attempts = $3, run_at = $4, last_error = $5,
            claim_token = NULL, claimed_until = NULL
          WHERE ${currentClaim} RETURNING id`,
        [claim.id, claim.token, attempts, retryAt, message],
      );
      if (row) return { attempts, retryAt };
    },

    /** Deletes copied rows after a day, and rows nobody could copy within 30 days. */
    async purge() {
      const timestamp = now();
      const rows = await database.query(
        `DELETE FROM activity_outbox
          WHERE (status = 'done' AND created_at < $1)
             OR (status IN ('pending', 'failed') AND created_at < $2)
          RETURNING id`,
        [iso(timestamp - keepDoneMs), iso(timestamp - keepWaitingMs)],
      );
      return rows.length;
    },
  };
}

type OutboxQueue = ReturnType<typeof createOutboxQueue>;
type WorkerLog = Pick<typeof logger, "info" | "error">;

/**
 * A copy that has not finished by now counts as failed. Without this, a network that silently
 * drops packets would leave the insert waiting forever, and every event behind it would wait too.
 * If the slow insert does land later, the retry is ignored as a duplicate.
 */
export const copyTimeoutMs = 15_000;

/** Copies one outbox row to the store. Returns false when nothing is waiting. */
export async function relayNextActivity(queue: OutboxQueue, store: ActivityStore, log: WorkerLog = logger, timeoutMs = copyTimeoutMs) {
  const claim = await queue.claim();
  if (!claim) return false;
  try {
    const stored = await withinTimeout(store.record(claim.event, { at: claim.at, outboxId: claim.id }), timeoutMs);
    if (!stored) log.info("Activity event was already in MongoDB; marking it done", { outbox_id: claim.id });
    await queue.complete(claim);
  } catch (error) {
    const failure = await queue.fail(claim, error);
    if (failure) {
      log.error("Could not copy an activity event to MongoDB; will retry", { outbox_id: claim.id, attempts: failure.attempts, retry_at: failure.retryAt, error });
    }
  }
  return true;
}

const purgeEveryMs = 60 * 60_000;
/** How long to wait when the outbox is empty. Short, so the feed updates soon after a change. */
const idleWaitMs = 500;

export async function runActivityRelay(queue: OutboxQueue, store: ActivityStore, signal: AbortSignal, log: WorkerLog = logger) {
  let lastPurge = -Infinity;
  while (!signal.aborted) {
    if (performance.now() - lastPurge >= purgeEveryMs) {
      lastPurge = performance.now();
      try {
        const purged = await queue.purge();
        if (purged > 0) log.info("Removed old activity outbox rows", { rows: purged });
      } catch (error) {
        log.error("Could not clean up the activity outbox", { error });
      }
    }
    try {
      if (await relayNextActivity(queue, store, log)) continue;
    } catch (error) {
      log.error("Could not read the activity outbox", { error });
    }
    try {
      await delay(idleWaitMs, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
