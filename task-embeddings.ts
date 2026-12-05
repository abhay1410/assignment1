import type { TaskDatabase } from "./database.ts";
import { embeddingDimensions } from "./embeddings.ts";

export type EmbeddedTask = {
  id: number;
  title: string;
  description: string | null;
  status: string;
  embedding: number[];
};

/**
 * Both databases accept the same text for a vector: "[0.1,0.2,...]".
 * SQLite keeps it as plain JSON text; PostgreSQL turns it into a pgvector value.
 */
function vectorText(vector: number[]) {
  if (vector.length !== embeddingDimensions || !vector.every(Number.isFinite)) {
    throw new Error(`An embedding must be ${embeddingDimensions} finite numbers.`);
  }
  return JSON.stringify(vector);
}

/** Stores a task's vector. Returns false if the task no longer exists (it may have been deleted). */
export async function saveTaskEmbedding(database: TaskDatabase, taskId: number, vector: number[], now = new Date()) {
  const value = database.dialect === "postgres" ? "$1::vector" : "$1";
  const rows = await database.query(
    `UPDATE tasks SET embedding = ${value}, embedded_at = $2 WHERE id = $3 RETURNING id`,
    [vectorText(vector), now.toISOString(), taskId],
  );
  return rows.length > 0;
}

/** One user's tasks that already have a vector. Tasks still waiting to be embedded are left out. */
export async function listEmbeddedTasks(database: TaskDatabase, userId: number): Promise<EmbeddedTask[]> {
  const embedding = database.dialect === "postgres" ? "embedding::text AS embedding" : "embedding";
  const rows = await database.query(
    `SELECT id, title, description, status, ${embedding}
       FROM tasks
      WHERE user_id = $1 AND embedding IS NOT NULL
      ORDER BY id`,
    [userId],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    title: String(row.title),
    description: row.description === null ? null : String(row.description),
    status: String(row.status),
    embedding: JSON.parse(String(row.embedding)) as number[],
  }));
}
