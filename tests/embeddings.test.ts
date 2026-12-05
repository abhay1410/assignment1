import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cosineSimilarity,
  createLocalEmbedder,
  embeddingDimensions,
  EmbeddingUnavailableError,
  taskEmbeddingText,
} from "../embeddings.ts";
import { createFakeEmbedder } from "./fake-embedder.ts";

function rank(query: number[], tasks: string[], vectors: number[][]) {
  return tasks
    .map((task, index) => ({ task, score: cosineSimilarity(query, vectors[index]) }))
    .sort((a, b) => b.score - a.score)
    .map(({ task }) => task);
}

test("cosineSimilarity measures direction, not length", () => {
  assert.equal(cosineSimilarity([1, 2, 3], [2, 4, 6]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
  assert.throws(() => cosineSimilarity([1, 2], [1, 2, 3]), /length 2 and 3/);
});

test("taskEmbeddingText includes the description only when there is one", () => {
  assert.equal(taskEmbeddingText("Call the plumber", null), "Call the plumber");
  assert.equal(taskEmbeddingText("Call the plumber", "About the leak"), "Call the plumber. About the leak");
});

test("The fake embedder is deterministic, 384-dimensional, and unit length", async () => {
  const embedder = createFakeEmbedder();
  const [first, second] = await embedder.embed(["Call the plumber", "Call the plumber"]);
  assert.equal(first.length, embeddingDimensions);
  assert.deepEqual(first, second);
  assert.ok(Math.abs(Math.hypot(...first) - 1) < 1e-12);
  assert.deepEqual(embedder.calls, [["Call the plumber", "Call the plumber"]]);
});

test("With the fake embedder, 'fix the sink' ranks the plumber above unrelated tasks", async () => {
  const tasks = ["Buy milk", "Book a dentist appointment", "Call the plumber"];
  const [query, ...vectors] = await createFakeEmbedder().embed(["fix the sink", ...tasks]);
  assert.deepEqual(rank(query, tasks, vectors), ["Call the plumber", "Buy milk", "Book a dentist appointment"]);
});

test("The local embedder loads the model once and reuses it", async () => {
  let loads = 0;
  const embedder = createLocalEmbedder({
    async load() {
      loads++;
      return async (texts) => ({ tolist: () => texts.map(() => new Array(embeddingDimensions).fill(0.1)) });
    },
  });
  await Promise.all([embedder.embed(["a"]), embedder.embed(["b", "c"])]);
  assert.equal((await embedder.embed(["d"])).length, 1);
  assert.equal(loads, 1);
  assert.deepEqual(await embedder.embed([]), []);
});

test("A model that fails to load gives EmbeddingUnavailableError and is retried only after a pause", async () => {
  let time = 0;
  let loads = 0;
  const embedder = createLocalEmbedder({
    retryAfterMs: 30_000,
    now: () => time,
    async load() {
      loads++;
      throw new Error("Model file missing");
    },
  });

  await assert.rejects(embedder.embed(["fix the sink"]), EmbeddingUnavailableError);
  time = 29_999;
  await assert.rejects(embedder.embed(["fix the sink"]), EmbeddingUnavailableError);
  assert.equal(loads, 1, "It should not try to load again during the pause.");
  time = 30_000;
  await assert.rejects(embedder.embed(["fix the sink"]), EmbeddingUnavailableError);
  assert.equal(loads, 2);
});

test("The local embedder rejects vectors of the wrong size", async () => {
  const embedder = createLocalEmbedder({
    load: async () => async (texts) => ({ tolist: () => texts.map(() => [0.1, 0.2]) }),
  });
  await assert.rejects(embedder.embed(["a"]), /unexpected size/);
});

// The real model downloads about 23 MB, so this runs only when asked: $env:RUN_MODEL_TESTS = "1"
test("The real model ranks 'Call the plumber' first for 'fix the sink'", {
  skip: process.env.RUN_MODEL_TESTS !== "1" && "set RUN_MODEL_TESTS=1 to run with the real model",
  timeout: 120_000,
}, async () => {
  const tasks = ["Buy milk", "Practice piano after lunch", "Call the plumber", "Pay the electricity bill"];
  const [query, ...vectors] = await createLocalEmbedder().embed(["fix the sink", ...tasks]);
  assert.equal(rank(query, tasks, vectors)[0], "Call the plumber");
});
