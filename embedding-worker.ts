import { setTimeout as delay } from "node:timers/promises";
import type { createEmbeddingQueue } from "./embedding-queue.ts";
import { taskEmbeddingText, type Embedder } from "./embeddings.ts";

type EmbeddingQueue = ReturnType<typeof createEmbeddingQueue>;
type WorkerLog = Pick<Console, "info" | "error">;

/** Takes one waiting 'embed_task' job, embeds the task's text, and stores the vector. */
export async function processNextEmbedding(queue: EmbeddingQueue, embedder: Embedder, log: WorkerLog = console) {
  const claim = await queue.claim();
  if (!claim) return false;

  try {
    const [vector] = await embedder.embed([taskEmbeddingText(claim.task.title, claim.task.description)]);
    if (await queue.save(claim, vector)) {
      log.info(`Embedded task ${claim.task.id}.`);
    } else {
      log.info(`Task ${claim.task.id} changed or was deleted while embedding; a newer job will handle it.`);
    }
    await queue.complete(claim);
  } catch (error) {
    const failure = await queue.fail(claim, error);
    if (failure?.retryAt) {
      log.error(`Embedding job ${claim.id} failed (${error instanceof Error ? error.message : error}). Retry at ${failure.retryAt}.`);
    } else if (failure) {
      log.error(`Embedding job ${claim.id} is dead after ${failure.attempts} failed attempts.`);
    }
  }
  return true;
}

export async function runEmbeddingWorker(queue: EmbeddingQueue, embedder: Embedder, signal: AbortSignal, log: WorkerLog = console) {
  while (!signal.aborted) {
    try {
      if (await processNextEmbedding(queue, embedder, log)) continue;
    } catch (error) {
      log.error("Could not process the embedding queue.", error);
    }
    try {
      await delay(1_000, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
