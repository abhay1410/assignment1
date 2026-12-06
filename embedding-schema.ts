// Day 9: every time a task is created, or its title or description changes, the database
// itself queues an 'embed_task' job. The request only writes a row; the worker does the slow AI part.

/** At most one waiting embedding job per task, so ten quick edits do not mean ten model runs. */
export const embeddingJobIndex = `CREATE UNIQUE INDEX IF NOT EXISTS jobs_queued_task_embedding ON jobs (task_id)
  WHERE type = 'embed_task' AND status IN ('pending', 'failed')`;

export const sqliteEmbeddingTriggers = `
  CREATE TRIGGER IF NOT EXISTS tasks_embed_after_insert
  AFTER INSERT ON tasks
  BEGIN
    INSERT INTO jobs (type, task_id, payload, run_at)
    VALUES ('embed_task', NEW.id, json_object('task_id', NEW.id, 'user_id', NEW.user_id),
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  END;

  CREATE TRIGGER IF NOT EXISTS tasks_embed_after_text_update
  AFTER UPDATE OF title, description ON tasks
  WHEN OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description
  BEGIN
    -- The old vector describes the old text, so it is cleared until the worker makes a new one.
    UPDATE tasks SET embedding = NULL, embedded_at = NULL WHERE id = NEW.id;
    DELETE FROM jobs WHERE task_id = NEW.id AND type = 'embed_task' AND status IN ('pending', 'failed');
    INSERT INTO jobs (type, task_id, payload, run_at)
    VALUES ('embed_task', NEW.id, json_object('task_id', NEW.id, 'user_id', NEW.user_id),
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  END;
`;

/** Tasks from before Day 9 (or whose jobs died) get a job when the app starts. */
export const sqliteEmbeddingBackfill = `
  INSERT INTO jobs (type, task_id, payload, run_at)
  SELECT 'embed_task', task.id, json_object('task_id', task.id, 'user_id', task.user_id),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM tasks AS task
  WHERE task.embedding IS NULL AND NOT EXISTS (
    SELECT 1 FROM jobs WHERE jobs.task_id = task.id AND jobs.type = 'embed_task'
      AND jobs.status IN ('pending', 'running', 'failed')
  )
`;

const postgresNow = `to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

export const postgresEmbeddingSchema = [
  embeddingJobIndex,
  `CREATE OR REPLACE FUNCTION schedule_task_embedding() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.title IS NOT DISTINCT FROM OLD.title AND NEW.description IS NOT DISTINCT FROM OLD.description THEN
        RETURN NEW;
      END IF;
      UPDATE tasks SET embedding = NULL, embedded_at = NULL WHERE id = NEW.id;
      DELETE FROM jobs WHERE task_id = NEW.id AND type = 'embed_task' AND status IN ('pending', 'failed');
    END IF;
    INSERT INTO jobs (type, task_id, payload, run_at)
    VALUES ('embed_task', NEW.id, json_build_object('task_id', NEW.id, 'user_id', NEW.user_id)::text, ${postgresNow});
    RETURN NEW;
  END;
  $$`,
  `CREATE OR REPLACE TRIGGER tasks_schedule_embedding
    AFTER INSERT OR UPDATE OF title, description ON tasks
    FOR EACH ROW EXECUTE FUNCTION schedule_task_embedding()`,
];

/** Data, not schema: runs on every start, even when the schema is already up to date. */
export const postgresEmbeddingBackfill = `INSERT INTO jobs (type, task_id, payload, run_at)
  SELECT 'embed_task', task.id, json_build_object('task_id', task.id, 'user_id', task.user_id)::text, ${postgresNow}
  FROM tasks AS task
  WHERE task.embedding IS NULL AND NOT EXISTS (
    SELECT 1 FROM jobs WHERE jobs.task_id = task.id AND jobs.type = 'embed_task'
      AND jobs.status IN ('pending', 'running', 'failed')
  )`;
