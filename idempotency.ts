// Idempotency-Key on POST: a client that never got its answer can send the same request again
// and get the original answer back, instead of a second task.
//
// The client makes up a key for each thing it wants to create and repeats it on every retry.
// The key, the new task and the answer are saved in ONE transaction, so there is no moment where
// the task exists but the key does not (a crash there would let a retry create it twice).
//
// Two copies arriving at the same moment are settled by the primary key: the second INSERT waits
// until the first transaction ends. If that committed, the second replays its answer; if it
// rolled back, the second goes ahead as if it were the first.
//
// Only successes are remembered. A request that failed created nothing, so its retry runs afresh.

import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { TaskDatabase, TaskTransaction } from "./database.ts";
import { logger } from "./log.ts";

export const idempotencySchema = [
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    -- Per user, not per API key: rotating the API key between two tries must not create a second task.
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    -- The JSON that was sent back. Empty only inside the transaction that is creating it.
    response TEXT NOT NULL DEFAULT '',
    created_ms BIGINT NOT NULL,
    PRIMARY KEY (user_id, idempotency_key)
  )`,
  "CREATE INDEX IF NOT EXISTS idempotency_keys_by_time ON idempotency_keys (created_ms)",
];

/** Long enough for a client that was offline overnight; after this a key may be used again. */
export const idempotencyRetentionMs = 24 * 60 * 60_000;

/** 1 to 255 visible ASCII characters. Clients should send a random UUID. */
export const isIdempotencyKey = (key: string) => /^[\x21-\x7e]{1,255}$/.test(key);

export type Once<T> = { outcome: "created" | "replayed"; value: T } | { outcome: "mismatch" };

/**
 * Runs `create` the first time this user sends this key, and returns the saved result after that.
 * "mismatch" means the key came back with a different request, which is a bug in the client:
 * replaying would silently drop the new request, and creating would break the promise.
 */
export async function createOnce<T>(
  tx: TaskTransaction, { userId, key, request, nowMs }: { userId: number; key: string; request: unknown; nowMs: number },
  create: () => Promise<T>,
): Promise<Once<T>> {
  const hash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const [claimed] = await tx.query(
    `INSERT INTO idempotency_keys (user_id, idempotency_key, request_hash, created_ms) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, idempotency_key) DO NOTHING RETURNING user_id`, [userId, key, hash, nowMs]);
  if (!claimed) {
    const [first] = await tx.query(
      "SELECT request_hash, response FROM idempotency_keys WHERE user_id = $1 AND idempotency_key = $2", [userId, key]);
    if (first.request_hash !== hash) return { outcome: "mismatch" };
    return { outcome: "replayed", value: JSON.parse(String(first.response)) as T };
  }
  const value = await create();
  await tx.query("UPDATE idempotency_keys SET response = $3 WHERE user_id = $1 AND idempotency_key = $2",
    [userId, key, JSON.stringify(value)]);
  return { outcome: "created", value };
}

export async function purgeIdempotencyKeys(database: TaskDatabase, nowMs: number) {
  return (await database.query("DELETE FROM idempotency_keys WHERE created_ms <= $1 RETURNING user_id", [nowMs - idempotencyRetentionMs])).length;
}

/** The worker's loop around purgeIdempotencyKeys: once an hour until shut down. */
export async function runIdempotencyJanitor(database: TaskDatabase, signal: AbortSignal, everyMs = 60 * 60_000) {
  while (!signal.aborted) {
    try {
      await purgeIdempotencyKeys(database, Date.now());
    } catch (error) {
      logger.error("Could not purge old idempotency keys", { error });
    }
    await sleep(everyMs, undefined, { signal }).catch(() => {});
  }
}
