import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { openTaskDatabase, useSqliteDatabase } from "./database.ts";
import { openPostgresDatabase } from "./postgres.ts";

export async function openConfiguredDatabase() {
  const envFile = new URL("./.env", import.meta.url);
  if (existsSync(envFile)) loadEnvFile(envFile);

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    try {
      return await openPostgresDatabase(databaseUrl);
    } catch {
      throw new Error("Could not start PostgreSQL. Check DATABASE_URL and database availability.");
    }
  }
  const path = process.env.TASKS_DB_PATH ?? new URL("./tasks.sqlite", import.meta.url);
  return useSqliteDatabase(openTaskDatabase(path));
}
