import { DatabaseSync, type StatementSync } from "node:sqlite";
import { activityOutboxSchema } from "./activity-outbox.ts";
import { apiKeySchema } from "./api-keys.ts";
import { errorLogSchema } from "./error-log.ts";
import { idempotencySchema } from "./idempotency.ts";
import { shareSchema } from "./share-links.ts";
import { embeddingJobIndex, sqliteEmbeddingBackfill, sqliteEmbeddingTriggers } from "./embedding-schema.ts";
import { reminderDeliverySchema, reminderJobSchema, sqliteReminderTriggers } from "./reminder-schema.ts";

export type SqlValue = string | number | null;
export type DatabaseRow = Record<string, unknown>;
export type SqlStatement = { sql: string; values?: SqlValue[] };

/** The queries you can run inside `withTransaction`: they all belong to the same transaction. */
export type TaskTransaction = { query(sql: string, values?: SqlValue[]): Promise<DatabaseRow[]> };

export interface TaskDatabase {
  readonly dialect: "sqlite" | "postgres";
  query(sql: string, values?: SqlValue[]): Promise<DatabaseRow[]>;
  /** Runs a fixed list of statements in one transaction. */
  transaction(statements: SqlStatement[]): Promise<DatabaseRow[][]>;
  /**
   * Runs `work` in one transaction, so a later query can use an earlier one's result (for
   * example the id of the task just inserted). Everything commits together when `work`
   * finishes, or is rolled back if it throws. Inside `work`, use only `tx`, never `database`.
   */
  withTransaction<T>(work: (tx: TaskTransaction) => Promise<T>): Promise<T>;
  close(): void | Promise<void>;
  /** PostgreSQL only: the connection pool right now, for load test diagnostics. */
  poolStats?(): { max: number; open: number; idle: number; waiting: number };
}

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

export function useSqliteDatabase(database: DatabaseSync): TaskDatabase {
  const prepared = new Map<string, StatementSync>();

  function query(sql: string, values: SqlValue[] = []) {
    let statement = prepared.get(sql);
    if (!statement) {
      statement = database.prepare(sql);
      prepared.set(sql, statement);
    }
    // SQLite can bind the same $1, $2, ... placeholders used by PostgreSQL by name.
    const parameters = Object.fromEntries(values.map((value, index) => [`$${index + 1}`, value]));
    return statement.all(parameters);
  }

  // SQLite has one connection, so a transaction is open for everyone using it. `withTransaction`
  // calls run one after another, and a query from outside an open one is refused instead of
  // silently becoming part of it. (SQLite queries here finish immediately, so as long as `work`
  // only awaits `tx`, nothing else can run in between.)
  let insideTransaction = false;
  let previousTransaction: Promise<unknown> = Promise.resolve();
  function refuseInsideTransaction() {
    if (insideTransaction) throw new Error("A query ran outside the open transaction. Use the transaction's own query().");
  }

  return {
    dialect: "sqlite",
    async query(sql, values) {
      refuseInsideTransaction();
      return query(sql, values);
    },
    async transaction(statements) {
      refuseInsideTransaction();
      return runTaskTransaction(database, () => statements.map(({ sql, values }) => query(sql, values)));
    },
    withTransaction(work) {
      const run = previousTransaction.then(async () => {
        database.exec("BEGIN IMMEDIATE");
        insideTransaction = true;
        try {
          const result = await work({ query: async (sql, values) => query(sql, values) });
          database.exec("COMMIT");
          return result;
        } catch (error) {
          if (database.isTransaction) database.exec("ROLLBACK");
          throw error;
        } finally {
          insideTransaction = false;
        }
      });
      previousTransaction = run.catch(() => {});
      return run;
    },
    close() {
      database.close();
    },
  };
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
      if (!columns.some((column) => column.name === "remind_at")) {
        database.exec("ALTER TABLE tasks ADD COLUMN remind_at TEXT");
      }
      // Semantic search: the task's vector as a JSON array of 384 numbers. NULL means "not embedded yet".
      if (!columns.some((column) => column.name === "embedding")) {
        database.exec("ALTER TABLE tasks ADD COLUMN embedding TEXT");
      }
      if (!columns.some((column) => column.name === "embedded_at")) {
        database.exec("ALTER TABLE tasks ADD COLUMN embedded_at TEXT");
      }
      for (const sql of reminderJobSchema("INTEGER PRIMARY KEY AUTOINCREMENT")) database.exec(sql);
      const jobColumns = database.prepare("PRAGMA table_info(jobs)").all();
      for (const name of ["claim_token", "claimed_until"]) {
        if (!jobColumns.some((column) => column.name === name)) database.exec(`ALTER TABLE jobs ADD COLUMN ${name} TEXT`);
      }
      for (const sql of reminderDeliverySchema) database.exec(sql);
      for (const sql of activityOutboxSchema("INTEGER PRIMARY KEY AUTOINCREMENT")) database.exec(sql);
      for (const sql of apiKeySchema("INTEGER PRIMARY KEY AUTOINCREMENT")) database.exec(sql);
      for (const sql of errorLogSchema("INTEGER PRIMARY KEY AUTOINCREMENT")) database.exec(sql);
      for (const sql of idempotencySchema) database.exec(sql);
      for (const sql of shareSchema("INTEGER PRIMARY KEY AUTOINCREMENT")) database.exec(sql);
      database.exec(sqliteReminderTriggers);
      database.exec(embeddingJobIndex);
      database.exec(sqliteEmbeddingTriggers);
      database.exec(sqliteEmbeddingBackfill);
    });
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
