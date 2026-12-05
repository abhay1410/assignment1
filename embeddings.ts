import { homedir } from "node:os";
import { join } from "node:path";

/** all-MiniLM-L6-v2 turns any text into 384 numbers. */
export const embeddingDimensions = 384;
export const embeddingModel = "Xenova/all-MiniLM-L6-v2";

/**
 * Anything that can turn texts into vectors. The app only depends on this shape,
 * so tests can pass a fake embedder and never download the real model.
 */
export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
}

/** Thrown when the model cannot be loaded, so callers can answer 503 instead of crashing. */
export class EmbeddingUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("The semantic search model is not available right now.", { cause });
    this.name = "EmbeddingUnavailableError";
  }
}

/** The text we embed for a task: its title, plus the description when there is one. */
export function taskEmbeddingText(title: string, description: string | null) {
  return description ? `${title}. ${description}` : title;
}

/** How much two vectors point the same way: 1 is the same direction, 0 is unrelated. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) {
    throw new Error(`Cannot compare vectors of length ${a.length} and ${b.length}.`);
  }
  let dot = 0;
  let lengthA = 0;
  let lengthB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    lengthA += a[i] * a[i];
    lengthB += b[i] * b[i];
  }
  if (lengthA === 0 || lengthB === 0) return 0;
  return dot / (Math.sqrt(lengthA) * Math.sqrt(lengthB));
}

type FeatureExtractor = (texts: string[], options: { pooling: "mean"; normalize: true }) => Promise<{ tolist(): unknown }>;
type LoadModel = () => Promise<FeatureExtractor>;

/** Where the downloaded model is kept: outside the repo, so it is never committed. */
export function modelCacheDirectory() {
  return process.env.MODEL_CACHE_DIR ?? join(homedir(), ".cache", "task-tracker-models");
}

async function loadTransformersModel(): Promise<FeatureExtractor> {
  // Imported only when first needed: if the library itself is broken, the rest of the app still starts.
  const { env, pipeline } = await import("@xenova/transformers");
  env.cacheDir = modelCacheDirectory();
  return await pipeline("feature-extraction", embeddingModel) as unknown as FeatureExtractor;
}

/**
 * The real embedder. The model loads on first use and then stays in memory.
 * After a failed load it waits `retryAfterMs` before trying again, so a broken
 * model does not slow down every request.
 */
export function createLocalEmbedder({
  load = loadTransformersModel,
  retryAfterMs = 30_000,
  now = () => performance.now(),
}: { load?: LoadModel; retryAfterMs?: number; now?: () => number } = {}): Embedder {
  let model: Promise<FeatureExtractor> | undefined;
  let failedAt = -Infinity;

  async function getModel() {
    if (!model) {
      if (now() - failedAt < retryAfterMs) throw new EmbeddingUnavailableError();
      model = load();
    }
    try {
      return await model;
    } catch (error) {
      model = undefined;
      failedAt = now();
      throw new EmbeddingUnavailableError(error);
    }
  }

  return {
    async embed(texts) {
      if (texts.length === 0) return [];
      const extract = await getModel();
      const output = await extract(texts, { pooling: "mean", normalize: true });
      const vectors = output.tolist() as number[][];
      if (vectors.length !== texts.length || vectors.some((vector) => vector.length !== embeddingDimensions)) {
        throw new Error("The embedding model returned vectors of an unexpected size.");
      }
      return vectors;
    },
  };
}
