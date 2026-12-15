// The error table: so "it broke yesterday" can be answered after the logs have scrolled away.
//
// Logs on Render's free plan are a live stream with a short history, and they are text. This
// keeps the errors themselves in the database for 30 days, with what is needed to find them again:
// when, which process, the request id, the user and key, the route, and the stack.
//
// It is fed by the logger (log.ts): every line logged at "error" with an `error` field is a row:
// an unhandled route error, a dependency that is down (the activity feed, search), a job that
// died, a worker loop that failed. The line is redacted before it gets here, so the table holds
// no more than the logs do.

import { setTimeout as sleep } from "node:timers/promises";
import type { TaskDatabase } from "./database.ts";
import { logger, type LogFields, type Logger } from "./log.ts";

export function errorLogSchema(idColumn: string) {
  return [
    `CREATE TABLE IF NOT EXISTS error_events (
      id ${idColumn},
      at TEXT NOT NULL,
      process TEXT,
      message TEXT NOT NULL,
      request_id TEXT,
      -- No foreign keys: an error about a user or key is still worth keeping after they are deleted.
      user_id INTEGER,
      key_id INTEGER,
      method TEXT,
      route TEXT,
      error_name TEXT,
      error_message TEXT,
      stack TEXT,
      -- Any other fields of the log line (job_id, task_id, attempts, ...), as JSON.
      context TEXT
    )`,
    "CREATE INDEX IF NOT EXISTS error_events_by_time ON error_events (at)",
    "CREATE INDEX IF NOT EXISTS error_events_by_request ON error_events (request_id)",
  ];
}

export const errorRetentionDays = 30;
/** At most this many rows per minute per process; the rest are counted, not stored. */
export const errorsPerMinute = 30;

const columnFields = new Set(["level", "time", "message", "process", "request_id", "user_id", "key_id", "method", "route", "error"]);
const clip = (value: unknown, max: number) => typeof value === "string" ? value.slice(0, max) : null;
const integer = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? value : null;

/**
 * A sink for logger.addErrorSink: stores each error line. Never throws, never waits: the insert
 * runs on its own, after the current work, and a failure to store is logged as a warning (warnings
 * are not stored, so a broken table cannot loop).
 *
 * The cap matters: a bug that fails every request would otherwise add one write per request to the
 * database that is already in trouble. Past the cap, errors are counted, and one row says how many
 * were skipped.
 */
export function errorRecorder(database: TaskDatabase, log: Logger, now = Date.now) {
  let windowStart = 0;
  let stored = 0;
  let skipped = 0;

  function insert(line: LogFields) {
    const error = (line.error ?? {}) as { name?: unknown; message?: unknown; stack?: unknown };
    const context = Object.fromEntries(Object.entries(line).filter(([key]) => !columnFields.has(key)));
    setImmediate(() => {
      database.query(
        `INSERT INTO error_events (at, process, message, request_id, user_id, key_id, method, route, error_name, error_message, stack, context)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          typeof line.time === "string" ? line.time : new Date(now()).toISOString(),
          clip(line.process, 50), clip(line.message, 500) ?? "error", clip(line.request_id, 128),
          integer(line.user_id), integer(line.key_id), clip(line.method, 10), clip(line.route, 100),
          clip(error.name, 100), clip(error.message, 2_000), clip(error.stack, 8_000),
          Object.keys(context).length ? JSON.stringify(context).slice(0, 4_000) : null,
        ],
      ).catch((failure) => log.warn("Could not store an error in error_events", { reason: String(failure?.message ?? failure) }));
    });
  }

  return (line: LogFields) => {
    const minute = Math.floor(now() / 60_000);
    if (minute !== windowStart) {
      if (skipped > 0) {
        insert({ time: new Date(now()).toISOString(), process: line.process, message: "Error log cap reached; errors were not stored",
          error: { name: "ErrorLogCap", message: `${skipped} more errors in that minute were only logged, not stored` }, skipped });
      }
      windowStart = minute;
      stored = 0;
      skipped = 0;
    }
    if (stored >= errorsPerMinute) {
      skipped++;
      return;
    }
    stored++;
    insert(line);
  };
}

export type ErrorQuery = { since: string; until: string; requestId?: string; userId?: number; limit: number };

/** Newest first, for GET /admin/errors. */
export async function listErrors(database: TaskDatabase, { since, until, requestId, userId, limit }: ErrorQuery) {
  const rows = await database.query(
    `SELECT id, at, process, message, request_id, user_id, key_id, method, route, error_name, error_message, stack, context
     FROM error_events
     WHERE at >= $1 AND at < $2
       AND (request_id = $3 OR CAST($3 AS TEXT) IS NULL)
       AND (user_id = CAST($4 AS INTEGER) OR CAST($4 AS INTEGER) IS NULL)
     ORDER BY at DESC, id DESC
     LIMIT $5`,
    [since, until, requestId ?? null, userId ?? null, limit],
  );
  return rows.map(({ context, ...row }) => ({
    ...row,
    id: Number(row.id),
    user_id: row.user_id === null ? null : Number(row.user_id),
    key_id: row.key_id === null ? null : Number(row.key_id),
    context: typeof context === "string" ? JSON.parse(context) : null,
  }));
}

/** Errors older than 30 days are deleted. */
export async function purgeErrorEvents(database: TaskDatabase, nowMs: number) {
  const cutoff = new Date(nowMs - errorRetentionDays * 86_400_000).toISOString();
  return (await database.query("DELETE FROM error_events WHERE at < $1 RETURNING id", [cutoff])).length;
}

/** The worker's loop around purgeErrorEvents: once an hour until shut down. */
export async function runErrorLogJanitor(database: TaskDatabase, signal: AbortSignal, everyMs = 60 * 60_000) {
  while (!signal.aborted) {
    try {
      const purged = await purgeErrorEvents(database, Date.now());
      if (purged > 0) logger.info("Removed old error_events rows", { rows: purged });
    } catch (error) {
      logger.error("Could not purge old error_events rows", { error });
    }
    await sleep(everyMs, undefined, { signal }).catch(() => {});
  }
}
