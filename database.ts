import { DatabaseSync } from "node:sqlite";

const aiGeneratedColumn = "ai_generated INTEGER NOT NULL DEFAULT 0 CHECK (ai_generated IN (0, 1))";

export function runTaskTransaction<T>(database: DatabaseSync, work: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) {
      database.exec("ROLLBACK");
    }
    throw error;
  }
}

export function openTaskDatabase(path: string | URL) {
  const database = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    runTaskTransaction(database, () => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );

        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY NOT NULL,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions (expires_at);
      `);

      const existingTaskColumns = database.prepare("PRAGMA table_info(tasks)").all();
      if (existingTaskColumns.length && !existingTaskColumns.some((column) => column.name === "user_id")) {
        database.exec("ALTER TABLE tasks RENAME TO legacy_tasks");
      }

      database.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT,
          status TEXT NOT NULL DEFAULT 'todo'
            CHECK (status IN ('todo', 'in_progress', 'done')),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          ${aiGeneratedColumn}
        );

        CREATE INDEX IF NOT EXISTS tasks_by_owner ON tasks (user_id, id);
      `);

      const columns = database.prepare("PRAGMA table_info(tasks)").all();
      if (!columns.some((column) => column.name === "ai_generated")) {
        database.exec(`ALTER TABLE tasks ADD COLUMN ${aiGeneratedColumn}`);
      }
    });
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
