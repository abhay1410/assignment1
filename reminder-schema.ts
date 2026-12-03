export function reminderJobSchema(idColumn: string) {
  return [
    `CREATE TABLE IF NOT EXISTS jobs (
      id ${idColumn},
      type TEXT NOT NULL,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      run_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'done', 'failed', 'dead')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      last_error TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS jobs_due ON jobs (run_at, id)
      WHERE status IN ('pending', 'failed')`,
    `CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_task_reminder ON jobs (task_id)
      WHERE type = 'task_reminder' AND status IN ('pending', 'running', 'failed')`,
    "CREATE INDEX IF NOT EXISTS jobs_by_task ON jobs (task_id)",
  ];
}

export const reminderDeliverySchema = [
  `CREATE INDEX IF NOT EXISTS jobs_expired_claims ON jobs (claimed_until, id)
    WHERE status = 'running'`,
  `CREATE TABLE IF NOT EXISTS deliveries (
    job_id INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
    delivered_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS notifications (
    job_id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS notifications_by_user ON notifications (user_id, created_at, job_id)",
];

export const sqliteReminderTriggers = `
  CREATE TRIGGER IF NOT EXISTS tasks_schedule_reminder_after_insert
  AFTER INSERT ON tasks WHEN NEW.remind_at IS NOT NULL
  BEGIN
    INSERT INTO jobs (type, task_id, payload, run_at)
    VALUES ('task_reminder', NEW.id, json_object('task_id', NEW.id, 'user_id', NEW.user_id), NEW.remind_at);
  END;

  CREATE TRIGGER IF NOT EXISTS tasks_reschedule_reminder_after_update
  AFTER UPDATE OF remind_at ON tasks WHEN OLD.remind_at IS NOT NEW.remind_at
  BEGIN
    DELETE FROM jobs WHERE task_id = NEW.id AND type = 'task_reminder'
      AND status IN ('pending', 'running', 'failed');
    INSERT INTO jobs (type, task_id, payload, run_at)
    SELECT 'task_reminder', NEW.id, json_object('task_id', NEW.id, 'user_id', NEW.user_id), NEW.remind_at
    WHERE NEW.remind_at IS NOT NULL;
  END;
`;

export const postgresReminderTriggers = [
  `CREATE OR REPLACE FUNCTION schedule_task_reminder() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.remind_at IS NOT DISTINCT FROM OLD.remind_at THEN
        RETURN NEW;
      END IF;
      DELETE FROM jobs WHERE task_id = NEW.id AND type = 'task_reminder'
        AND status IN ('pending', 'running', 'failed');
    END IF;
    IF NEW.remind_at IS NOT NULL THEN
      INSERT INTO jobs (type, task_id, payload, run_at)
      VALUES ('task_reminder', NEW.id, json_build_object('task_id', NEW.id, 'user_id', NEW.user_id)::text, NEW.remind_at);
    END IF;
    RETURN NEW;
  END;
  $$`,
  `CREATE OR REPLACE TRIGGER tasks_schedule_reminder
    AFTER INSERT OR UPDATE OF remind_at ON tasks
    FOR EACH ROW EXECUTE FUNCTION schedule_task_reminder()`,
];
