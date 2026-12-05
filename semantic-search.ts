import type { TaskDatabase } from "./database.ts";
import { cosineSimilarity, type Embedder } from "./embeddings.ts";
import { listEmbeddedTasks } from "./task-embeddings.ts";

export type SearchResult = { id: number; title: string; description: string | null; status: string; score: number };

/**
 * Finds one user's tasks that mean something similar to `query`.
 *
 * 1. Turn the query into a vector (the only model call; the tasks were embedded earlier by the worker).
 * 2. Load this user's embedded tasks. Tasks still waiting for the worker are not included.
 * 3. Score each with cosine similarity and return the best first.
 *
 * This compares against every task one by one ("brute force"): fine for hundreds of tasks per user.
 */
export async function searchTasks(database: TaskDatabase, embedder: Embedder, userId: number, query: string, limit = 10) {
  const [[queryVector], tasks, [waiting]] = await Promise.all([
    embedder.embed([query]),
    listEmbeddedTasks(database, userId),
    database.query("SELECT COUNT(*) AS count FROM tasks WHERE user_id = $1 AND embedding IS NULL", [userId]),
  ]);

  const results: SearchResult[] = tasks
    .map(({ embedding, ...task }) => ({ ...task, score: roundScore(cosineSimilarity(queryVector, embedding)) }))
    .sort((a, b) => b.score - a.score || a.id - b.id)
    .slice(0, limit);

  return { query, results, not_embedded: Number(waiting?.count ?? 0) };
}

/** Three decimals are plenty to compare scores, and keep the JSON short. */
function roundScore(score: number) {
  return Math.round(score * 1000) / 1000;
}
