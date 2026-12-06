import type { SqlStatement } from "./database.ts";
import type { ActivityInput } from "./activity.ts";

// ---- The transactional outbox ----------------------------------------------------
// The problem: a task lives in PostgreSQL (or SQLite), its feed event lives in MongoDB, and
// no single transaction can cover two databases. Writing to MongoDB after the commit can
// MISS an event (MongoDB down, or the process stops between the two writes).
//
// The fix: write the event into this table, in the SAME transaction as the task. Either both
// rows commit or neither does, so "the task changed" and "there is an event to publish" can
// never disagree. A worker then copies each row to MongoDB, retrying until it succeeds.
//
// It is the Day 7 jobs pattern (status, attempts, run_at, claim token), in its own table
// because jobs.task_id must point at an existing task: a "deleted" event's task is gone,
// and a Smart Add event covers several tasks.

export function activityOutboxSchema(idColumn: string) {
  return [
    `CREATE TABLE IF NOT EXISTS activity_outbox (
      id ${idColumn},
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event TEXT NOT NULL,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'done', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      run_at TEXT NOT NULL,
      last_error TEXT,
      claim_token TEXT,
      claimed_until TEXT
    )`,
    // "What should the worker copy next?" Only waiting rows are in this index, so it stays small.
    `CREATE INDEX IF NOT EXISTS activity_outbox_due ON activity_outbox (run_at, id)
      WHERE status IN ('pending', 'failed')`,
    // "Which claims has a crashed worker left behind?"
    `CREATE INDEX IF NOT EXISTS activity_outbox_expired_claims ON activity_outbox (claimed_until, id)
      WHERE status = 'running'`,
  ];
}

/**
 * The INSERT that puts one event in the outbox. Run it inside the task's transaction.
 * `created_at` is when the task write happened: MongoDB gets this time, not the copy time,
 * so an event copied late still sorts where it belongs in the feed.
 */
export function insertOutboxEvent(event: ActivityInput, at: Date): SqlStatement {
  const time = at.toISOString();
  return {
    sql: `INSERT INTO activity_outbox (user_id, event, created_at, run_at) VALUES ($1, $2, $3, $4)`,
    values: [event.userId, JSON.stringify(event), time, time],
  };
}
