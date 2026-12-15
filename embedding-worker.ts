import { setTimeout as delay } from "node:timers/promises";
import type { createEmbeddingQueue } from "./embedding-queue.ts";
import { taskEmbeddingText, type Embedder } from "./embeddings.ts";
import { logger } from "./log.ts";

type EmbeddingQueue = ReturnType<typeof createEmbeddingQueue>;
type WorkerLog = Pick<typeof logger, "info" | "error">;

/** Takes one waiting 'embed_task' job, embeds the task's text, and stores the vector. */
export async function processNextEmbedding(queue: EmbeddingQueue, embedder: Embedder, log: WorkerLog = logger) {
  const claim = await queue.claim();
  if (!claim) return false;

  try {
    const [vector] = await embedder.embed([taskEmbeddingText(claim.task.title, claim.task.description)]);
    if (await queue.save(claim, vector)) {
      log.info("Embedded a task", { job_id: claim.id, task_id: claim.task.id });
    } else {
      log.info("Task changed or was deleted while embedding; a newer job will handle it", { job_id: claim.id, task_id: claim.task.id });
    }
    await queue.complete(claim);
  } catch (error) {
    const failure = await queue.fail(claim, error);
    if (failure?.retryAt) {
      log.error("Embedding failed; will retry", { job_id: claim.id, task_id: claim.task.id, attempts: failure.attempts, retry_at: failure.retryAt, error });
    } else if (failure) {
      log.error("Embedding job is dead after its last attempt", { job_id: claim.id, task_id: claim.task.id, attempts: failure.attempts, error });
    }
  }
  return true;
}

const reapEveryMs = 60_000;

export async function runEmbeddingWorker(queue: EmbeddingQueue, embedder: Embedder, signal: AbortSignal, log: WorkerLog = logger) {
  let lastReap = -Infinity;
  while (!signal.aborted) {
    // About once a minute, give long-dead jobs another chance (see reviveDead).
    if (performance.now() - lastReap >= reapEveryMs) {
      lastReap = performance.now();
      try {
        const revived = await queue.reviveDead();
        if (revived > 0) log.info("Retrying embedding jobs that had failed", { jobs: revived });
      } catch (error) {
        log.error("Could not retry failed embedding jobs", { error });
      }
    }
    try {
      if (await processNextEmbedding(queue, embedder, log)) continue;
    } catch (error) {
      log.error("Could not process the embedding queue", { error });
    }
    try {
      await delay(1_000, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
