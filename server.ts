import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { createTaskServer } from "./app.ts";
import { openTaskDatabase, useSqliteDatabase } from "./database.ts";
import { openPostgresDatabase } from "./postgres.ts";
import { createGroqTaskParser } from "./smart-add.ts";

const envFile = new URL("./.env", import.meta.url);
if (existsSync(envFile)) {
  loadEnvFile(envFile);
}

const databasePath = process.env.TASKS_DB_PATH ?? new URL("./tasks.sqlite", import.meta.url);
const databaseUrl = process.env.DATABASE_URL?.trim();
const database = databaseUrl
  ? await openPostgresDatabase(databaseUrl).catch(() => {
      console.error("Could not start PostgreSQL. Check DATABASE_URL and database availability.");
      process.exit(1);
    })
  : useSqliteDatabase(openTaskDatabase(databasePath));
const server = createTaskServer(database, createGroqTaskParser(process.env.GROQ_API_KEY), process.env.COOKIE_SECURE === "1", {
  cacheEnabled: process.env.TASKS_CACHE !== "0",
});
server.once("close", async () => {
  try {
    await database.close();
  } catch {
    console.error("Could not close the task database.");
  }
});

const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST ?? "127.0.0.1";
server.listen(port, host, () => {
  console.log(`Task database: ${databaseUrl ? "PostgreSQL" : "SQLite"}`);
  console.log(`Task API listening at http://${host}:${port}`);
});
