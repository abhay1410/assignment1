import { DatabaseSync } from "node:sqlite";

const sourceColumn = "source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'smart_add'))";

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
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    runTaskTransaction(database, () => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          description TEXT,
          status TEXT NOT NULL DEFAULT 'todo'
            CHECK (status IN ('todo', 'in_progress', 'done')),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          ${sourceColumn}
        )
      `);

      const columns = database.prepare("PRAGMA table_info(tasks)").all();
      if (!columns.some((column) => column.name === "source")) {
        database.exec(`ALTER TABLE tasks ADD COLUMN ${sourceColumn}`);
      }
    });
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
