import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { createTaskServer } from "./app.ts";
import { openTaskDatabase } from "./database.ts";
import { createGroqTaskParser } from "./smart-add.ts";

const envFile = new URL("./.env", import.meta.url);
if (existsSync(envFile)) {
  loadEnvFile(envFile);
}

const databasePath = process.env.TASKS_DB_PATH ?? new URL("./tasks.sqlite", import.meta.url);
const database = openTaskDatabase(databasePath);
const server = createTaskServer(database, createGroqTaskParser(process.env.GROQ_API_KEY), process.env.COOKIE_SECURE === "1");
server.once("close", () => database.close());

const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST ?? "127.0.0.1";
server.listen(port, host, () => {
  console.log(`Task API listening at http://${host}:${port}`);
});
