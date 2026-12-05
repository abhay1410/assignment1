import type { TaskDatabase } from "./database.ts";
import { cosineSimilarity, type Embedder } from "./embeddings.ts";
import { listEmbeddedTasks } from "./task-embeddings.ts";

export type SearchResult = { id: number; title: string; description: string | null; status: string; score: number };

/**
 * How many of the user's tasks have no vector yet, and how many of those have no embedding job
 * that is still trying (their job died; the worker's reaper will retry it later).
 */
const countUnembedded = `
  SELECT COUNT(*) AS waiting,
    COALESCE(SUM(CASE WHEN NOT EXISTS (
      SELECT 1 FROM jobs WHERE jobs.task_id = tasks.id AND jobs.type = 'embed_task'
        AND jobs.status IN ('pending', 'running', 'failed')
    ) THEN 1 ELSE 0 END), 0) AS failed
  FROM tasks
  WHERE user_id = $1 AND embedding IS NULL`;

/**
 * PostgreSQL ranks inside the database: `<=>` is pgvector's cosine distance (1 - cosine similarity).
 * Only the top `limit` rows come back, instead of every vector the user has.
 */
const rankInPostgres = `
  SELECT id, title, description, status, 1 - (embedding <=> $2::vector) AS score
  FROM tasks
  WHERE user_id = $1 AND embedding IS NOT NULL
  ORDER BY embedding <=> $2::vector, id
  LIMIT $3`;

/** SQLite has no vector type: load the user's vectors and score them in JavaScript ("brute force"). */
async function rankInJavaScript(database: TaskDatabase, userId: number, queryVector: number[], limit: number) {
  const tasks = await listEmbeddedTasks(database, userId);
  return tasks
    .map(({ embedding, ...task }) => ({ ...task, score: cosineSimilarity(queryVector, embedding) }))
    .sort((a, b) => b.score - a.score || a.id - b.id)
    .slice(0, limit);
}

/**
 * Finds one user's tasks that mean something similar to `query`.
 *
 * 1. Turn the query into a vector (the only model call; the tasks were embedded earlier by the worker).
 * 2. Rank this user's embedded tasks by cosine similarity: in PostgreSQL with pgvector, or in
 *    JavaScript for SQLite. Tasks still waiting for the worker are not included.
 */
export async function searchTasks(database: TaskDatabase, embedder: Embedder, userId: number, query: string, limit = 10) {
  const [[queryVector], [counts]] = await Promise.all([
    embedder.embed([query]),
    database.query(countUnembedded, [userId]),
  ]);

  const ranked = database.dialect === "postgres"
    ? await database.query(rankInPostgres, [userId, JSON.stringify(queryVector), limit])
    : await rankInJavaScript(database, userId, queryVector, limit);

  const results: SearchResult[] = ranked.map((task) => ({
    id: Number(task.id),
    title: String(task.title),
    description: task.description === null ? null : String(task.description),
    status: String(task.status),
    score: roundScore(Number(task.score)),
  }));

  return {
    query,
    results,
    not_embedded: Number(counts?.waiting ?? 0),
    index_failed: Number(counts?.failed ?? 0),
  };
}

/** Three decimals are plenty to compare scores, and keep the JSON short. */
function roundScore(score: number) {
  return Math.round(score * 1000) / 1000;
}
