import { createTaskServer } from "./app.ts";
import { openConfiguredDatabase } from "./database-config.ts";
import { createLocalEmbedder } from "./embeddings.ts";
import { createGroqTaskParser } from "./smart-add.ts";

const database = await openConfiguredDatabase();
const server = createTaskServer(database, createGroqTaskParser(process.env.GROQ_API_KEY), process.env.COOKIE_SECURE === "1", {
  cacheEnabled: process.env.TASKS_CACHE !== "0",
  // Loads the model on the first search, then keeps it in memory.
  embedder: createLocalEmbedder(),
});

function stop() {
  if (!server.listening) return;
  server.closeTaskSockets();
  server.close();
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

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
  console.log(`Task database: ${database.dialect === "postgres" ? "PostgreSQL" : "SQLite"}`);
  console.log(`Task API listening at http://${host}:${port}`);
});
