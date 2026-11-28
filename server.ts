import { createTaskServer } from "./app.ts";
import { openTaskDatabase } from "./database.ts";

const databasePath = process.env.TASKS_DB_PATH ?? new URL("./tasks.sqlite", import.meta.url);
const database = openTaskDatabase(databasePath);
const server = createTaskServer(database);
server.once("close", () => database.close());

const port = Number(process.env.PORT ?? 8000);
server.listen(port, "127.0.0.1", () => {
  console.log(`Task API listening at http://127.0.0.1:${port}`);
});
