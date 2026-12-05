// Day 9: how long does semantic search take as one user's task count grows?
// Run with: npm run benchmark:search
// Set BENCHMARK_DATABASE_URL to a disposable PostgreSQL database with pgvector to time that path too.
// The model is skipped (a fixed query vector stands in for it), so this times only the part that
// grows with the number of tasks: finding and ranking the stored vectors.
import { openTaskDatabase, useSqliteDatabase, type TaskDatabase } from "../database.ts";
import { embeddingDimensions, type Embedder } from "../embeddings.ts";
import { openPostgresDatabase } from "../postgres.ts";
import { searchTasks } from "../semantic-search.ts";

function randomUnitVector() {
  const vector = Array.from({ length: embeddingDimensions }, () => Math.random() * 2 - 1);
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
}

const queryVector = randomUnitVector();
const instantModel: Embedder = { embed: async (texts) => texts.map(() => queryVector) };
const sizes = [100, 1_000, 10_000, 50_000];
const runs = 7;

async function medianSearchMs(database: TaskDatabase, userId: number) {
  await searchTasks(database, instantModel, userId, "warm up");
  const times = [];
  for (let run = 0; run < runs; run++) {
    const started = performance.now();
    await searchTasks(database, instantModel, userId, "fix the sink");
    times.push(performance.now() - started);
  }
  return times.sort((a, b) => a - b)[runs >> 1];
}

async function sqliteTimings() {
  const timings = [];
  for (const count of sizes) {
    const sqlite = openTaskDatabase(":memory:");
    sqlite.exec("INSERT INTO users (id, email, password_hash) VALUES (1, 'bench@example.com', 'x')");
    sqlite.exec("DROP TRIGGER tasks_embed_after_insert"); // no jobs needed: vectors are written directly
    const insert = sqlite.prepare("INSERT INTO tasks (user_id, title, embedding) VALUES (1, ?, ?)");
    sqlite.exec("BEGIN");
    for (let i = 0; i < count; i++) insert.run(`Task ${i}`, JSON.stringify(randomUnitVector()));
    sqlite.exec("COMMIT");
    timings.push(await medianSearchMs(useSqliteDatabase(sqlite), 1));
    sqlite.close();
  }
  return timings;
}

async function postgresTimings(connectionString: string) {
  const database = await openPostgresDatabase(connectionString);
  const timings = [];
  try {
    for (const count of sizes) {
      const [user] = await database.query(
        "INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [`bench-${Date.now()}-${count}@example.com`]);
      const userId = Number(user.id);
      try {
        // Random vectors generated inside PostgreSQL. The trigger's jobs are removed right after.
        await database.transaction([
          {
            sql: `INSERT INTO tasks (user_id, title, embedding)
              SELECT $1, 'Task ' || n, ARRAY(SELECT random() * 2 - 1 FROM generate_series(1, ${embeddingDimensions}) WHERE n > 0)::vector
              FROM generate_series(1, $2) AS n`,
            values: [userId, count],
          },
          { sql: "DELETE FROM jobs WHERE task_id IN (SELECT id FROM tasks WHERE user_id = $1)", values: [userId] },
          { sql: "ANALYZE tasks" },
        ]);
        timings.push(await medianSearchMs(database, userId));
      } finally {
        await database.query("DELETE FROM users WHERE id = $1", [userId]);
      }
    }
  } finally {
    await database.close();
  }
  return timings;
}

const sqlite = await sqliteTimings();
const postgresUrl = process.env.BENCHMARK_DATABASE_URL;
const postgres = postgresUrl ? await postgresTimings(postgresUrl) : undefined;

console.log(`| Tasks per user | SQLite (JS brute force) |${postgres ? " PostgreSQL (pgvector <=>, no index) |" : ""}`);
console.log(`| ---: | ---: |${postgres ? " ---: |" : ""}`);
sizes.forEach((count, index) => {
  const pg = postgres ? ` ${postgres[index].toFixed(1)} ms |` : "";
  console.log(`| ${count.toLocaleString("en-US")} | ${sqlite[index].toFixed(1)} ms |${pg}`);
});
