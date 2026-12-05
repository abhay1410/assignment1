import { randomUUID } from "node:crypto";
import type { TaskDatabase } from "./database.ts";
import { EmbeddingUnavailableError } from "./embeddings.ts";
import { saveTaskEmbedding, type TaskText } from "./task-embeddings.ts";

export type EmbeddingClaim = { id: number; token: string; attempts: number; task: TaskText };

const claimDurationMs = 60_000;
const maxAttempts = 5;
const retryBaseMs = 5_000;
/** When the model itself is down, wait this long and try again without using up an attempt. */
const modelRetryMs = 30_000;
/** A dead embedding job gets a fresh set of attempts after this long, so no task stays unsearchable forever. */
export const deadJobRetryMs = 15 * 60_000;
const currentClaim = "id = $1 AND claim_token = $2 AND status = 'running'";

/**
 * The 'embed_task' side of the Day 7 jobs table. Same rules as reminders: claim one due job,
 * hold it for a minute, then mark it done, or failed with a growing wait, or dead after 5 tries.
 */
export function createEmbeddingQueue(database: TaskDatabase, now = Date.now) {
  const claimLock = database.dialect === "postgres" ? "FOR UPDATE SKIP LOCKED" : "";

  return {
    async claim(): Promise<EmbeddingClaim | undefined> {
      const timestamp = now();
      const token = randomUUID();
      // Both statements run in one transaction, so the task text matches the job we claimed.
      const [[job], [task]] = await database.transaction([
        {
          sql: `UPDATE jobs SET status = 'running', claim_token = $2, claimed_until = $3
            WHERE id = (
              SELECT id FROM jobs
              WHERE type = 'embed_task' AND (
                (status IN ('pending', 'failed') AND run_at <= $1)
                OR (status = 'running' AND claimed_until <= $1)
              )
              ORDER BY run_at, id LIMIT 1 ${claimLock}
            ) RETURNING id, attempts`,
          values: [new Date(timestamp).toISOString(), token, new Date(timestamp + claimDurationMs).toISOString()],
        },
        {
          sql: `SELECT task.id, task.title, task.description
            FROM jobs JOIN tasks AS task ON task.id = jobs.task_id
            WHERE jobs.claim_token = $1`,
          values: [token],
        },
      ]);
      if (!job || !task) return;
      return {
        id: Number(job.id),
        token,
        attempts: Number(job.attempts),
        task: { id: Number(task.id), title: String(task.title), description: task.description === null ? null : String(task.description) },
      };
    },

    /** Saves the vector, unless the task's text changed meanwhile. Returns whether it was saved. */
    async save(claim: EmbeddingClaim, vector: number[]) {
      return saveTaskEmbedding(database, claim.task, vector, new Date(now()));
    },

    async complete(claim: EmbeddingClaim) {
      await database.query(
        `UPDATE jobs SET status = 'done', claim_token = NULL, claimed_until = NULL WHERE ${currentClaim}`,
        [claim.id, claim.token],
      );
    },

    /**
     * The reaper. A job that failed 5 times is 'dead', and its task would never become searchable.
     * After `deadJobRetryMs` it goes back to 'pending' with a fresh set of attempts, unless the task
     * already has a vector or a newer job. Returns how many jobs were revived.
     */
    async reviveDead() {
      const timestamp = now();
      const rows = await database.query(
        `UPDATE jobs SET status = 'pending', attempts = 0, run_at = $1
          WHERE type = 'embed_task' AND status = 'dead' AND run_at <= $2
            AND id = (SELECT MAX(id) FROM jobs AS dead WHERE dead.task_id = jobs.task_id
                        AND dead.type = 'embed_task' AND dead.status = 'dead')
            AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id = jobs.task_id AND tasks.embedding IS NOT NULL)
            AND NOT EXISTS (
              SELECT 1 FROM jobs AS newer WHERE newer.task_id = jobs.task_id AND newer.type = 'embed_task'
                AND newer.status IN ('pending', 'running', 'failed')
            )
          RETURNING id`,
        [new Date(timestamp).toISOString(), new Date(timestamp - deadJobRetryMs).toISOString()],
      );
      return rows.length;
    },

    async fail(claim: EmbeddingClaim, error: unknown) {
      const modelDown = error instanceof EmbeddingUnavailableError;
      const attempts = modelDown ? claim.attempts : claim.attempts + 1;
      const status = attempts >= maxAttempts ? "dead" : "failed";
      const waitMs = modelDown ? modelRetryMs : 2 ** attempts * retryBaseMs;
      const retryAt = status === "failed" ? new Date(now() + waitMs).toISOString() : null;
      const message = error instanceof Error ? error.message : String(error);
      const [job] = await database.query(
        `UPDATE jobs SET status = $3, attempts = $4, run_at = COALESCE($5, run_at),
            last_error = $6, claim_token = NULL, claimed_until = NULL
          WHERE ${currentClaim} RETURNING id`,
        [claim.id, claim.token, status, attempts, retryAt, message.replaceAll("\0", "�").slice(0, 500)],
      );
      if (job) return { attempts, status, retryAt };
    },
  };
}
