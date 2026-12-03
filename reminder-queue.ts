import { randomUUID } from "node:crypto";
import type { TaskDatabase } from "./database.ts";

export type ReminderClaim = { id: number; taskId: number; token: string; attempts: number };

const claimDurationMs = 60_000;
const maxAttempts = 5;
const retryBaseMs = 5_000;
const currentClaim = "job.id = $1 AND job.claim_token = $2 AND job.status = 'running'";

export function createReminderQueue(database: TaskDatabase, now = Date.now) {
  const claimLock = database.dialect === "postgres" ? "FOR UPDATE SKIP LOCKED" : "";
  const deliveryLock = database.dialect === "postgres" ? "FOR UPDATE" : "";

  return {
    async claim(): Promise<ReminderClaim | undefined> {
      const timestamp = now();
      const token = randomUUID();
      const [[job]] = await database.transaction([{
        sql: `UPDATE jobs SET status = 'running', claim_token = $2, claimed_until = $3
          WHERE id = (
            SELECT id FROM jobs
            WHERE type = 'task_reminder' AND (
              (status IN ('pending', 'failed') AND run_at <= $1)
              OR (status = 'running' AND claimed_until <= $1)
            )
            ORDER BY run_at, id LIMIT 1 ${claimLock}
          ) RETURNING id, task_id, attempts`,
        values: [new Date(timestamp).toISOString(), token, new Date(timestamp + claimDurationMs).toISOString()],
      }]);
      if (typeof job?.id !== "number" || typeof job.task_id !== "number" || typeof job.attempts !== "number") return;
      return { id: job.id, taskId: job.task_id, token, attempts: job.attempts };
    },

    async deliver(claim: ReminderClaim) {
      const key = [claim.id, claim.token];
      const values = [...key, new Date(now()).toISOString()];
      const [, notifications] = await database.transaction([
        { sql: `SELECT job.id FROM jobs AS job WHERE ${currentClaim} ${deliveryLock}`, values: key },
        {
          sql: `INSERT INTO notifications (job_id, user_id, task_id, message, created_at)
            SELECT job.id, task.user_id, task.id, 'Reminder: ' || task.title, $3
            FROM jobs AS job JOIN tasks AS task ON task.id = job.task_id
            WHERE ${currentClaim} AND NOT EXISTS (SELECT 1 FROM deliveries WHERE job_id = job.id)
            ON CONFLICT(job_id) DO NOTHING RETURNING job_id`,
          values,
        },
        {
          sql: `INSERT INTO deliveries (job_id, delivered_at)
            SELECT job.id, $3 FROM jobs AS job WHERE ${currentClaim}
              AND EXISTS (SELECT 1 FROM notifications WHERE job_id = job.id)
            ON CONFLICT(job_id) DO NOTHING`,
          values,
        },
      ]);
      return notifications.length > 0;
    },

    async complete(claim: ReminderClaim) {
      await database.query(`UPDATE jobs AS job SET status = 'done', claim_token = NULL, claimed_until = NULL
        WHERE ${currentClaim} AND EXISTS (SELECT 1 FROM deliveries WHERE job_id = job.id)`, [claim.id, claim.token]);
    },

    async fail(claim: ReminderClaim, error: unknown) {
      const attempts = claim.attempts + 1;
      const status = attempts >= maxAttempts ? "dead" : "failed";
      const retryAt = status === "failed" ? new Date(now() + 2 ** attempts * retryBaseMs).toISOString() : null;
      const message = error instanceof Error ? error.message : String(error);
      const lastError = message.replaceAll("\0", "�").slice(0, 500);
      const [job] = await database.query(`UPDATE jobs AS job
        SET status = $3, attempts = attempts + 1, run_at = COALESCE($4, run_at),
          last_error = $5, claim_token = NULL, claimed_until = NULL
        WHERE ${currentClaim} AND NOT EXISTS (SELECT 1 FROM deliveries WHERE job_id = job.id)
        RETURNING id`, [claim.id, claim.token, status, retryAt, lastError]);
      if (job) return { attempts, status, retryAt };
    },
  };
}
