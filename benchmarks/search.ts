// Day 9: how long does brute-force semantic search take as one user's task count grows?
// Run with: node benchmarks/search.ts
// It skips the model (a fixed query vector stands in for it) and times the part that grows:
// loading every stored vector from SQLite, parsing it, and scoring it with cosine similarity.
import { openTaskDatabase, useSqliteDatabase } from "../database.ts";
import { embeddingDimensions, type Embedder } from "../embeddings.ts";
import { searchTasks } from "../semantic-search.ts";

function randomUnitVector() {
  const vector = Array.from({ length: embeddingDimensions }, () => Math.random() * 2 - 1);
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
}

const queryVector = randomUnitVector();
const instantModel: Embedder = { embed: async (texts) => texts.map(() => queryVector) };
const runs = 7;

console.log("| Tasks per user | Median search time |");
console.log("| ---: | ---: |");
for (const count of [100, 1_000, 10_000, 50_000]) {
  const sqlite = openTaskDatabase(":memory:");
  sqlite.exec("INSERT INTO users (id, email, password_hash) VALUES (1, 'bench@example.com', 'x')");
  sqlite.exec("DROP TRIGGER tasks_embed_after_insert"); // no jobs needed: vectors are written directly
  const insert = sqlite.prepare("INSERT INTO tasks (user_id, title, embedding) VALUES (1, ?, ?)");
  sqlite.exec("BEGIN");
  for (let i = 0; i < count; i++) insert.run(`Task ${i}`, JSON.stringify(randomUnitVector()));
  sqlite.exec("COMMIT");

  const database = useSqliteDatabase(sqlite);
  await searchTasks(database, instantModel, 1, "warm up");
  const times = [];
  for (let run = 0; run < runs; run++) {
    const started = performance.now();
    await searchTasks(database, instantModel, 1, "fix the sink");
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  console.log(`| ${count.toLocaleString("en-US")} | ${times[runs >> 1].toFixed(1)} ms |`);
  sqlite.close();
}
