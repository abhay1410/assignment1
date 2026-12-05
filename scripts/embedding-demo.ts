// Day 9, Phase 1: see embeddings and cosine similarity with real numbers.
// Run with: node scripts/embedding-demo.ts "fix the sink"
import { homedir } from "node:os";
import { join } from "node:path";
import { env, pipeline } from "@xenova/transformers";

// Keep the downloaded model (about 23 MB) outside the repo so it is never committed.
env.cacheDir = process.env.MODEL_CACHE_DIR ?? join(homedir(), ".cache", "task-tracker-models");

const query = process.argv[2] ?? "fix the sink";
const tasks = [
  "Call the plumber",
  "Kitchen tap is leaking",
  "Buy milk",
  "Book a dentist appointment",
  "Practice piano after lunch",
  "Pay the electricity bill",
];

// Cosine similarity: how much two arrows point the same way. 1 = same direction, 0 = unrelated.
function cosine(a: number[], b: number[]) {
  let dot = 0, lengthA = 0, lengthB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    lengthA += a[i] * a[i];
    lengthB += b[i] * b[i];
  }
  return dot / (Math.sqrt(lengthA) * Math.sqrt(lengthB));
}

console.log(`Model cache: ${env.cacheDir}`);
let started = performance.now();
const embed = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2");
console.log(`Model loaded in ${Math.round(performance.now() - started)} ms`);

started = performance.now();
const output = await embed([query, ...tasks], { pooling: "mean", normalize: true });
const vectors = output.tolist() as number[][];
console.log(`Embedded ${vectors.length} sentences in ${Math.round(performance.now() - started)} ms`);

const [queryVector, ...taskVectors] = vectors;
console.log(`\nEach sentence became ${queryVector.length} numbers. The first five for "${query}":`);
console.log(queryVector.slice(0, 5).map((n) => n.toFixed(4)).join(", "), "...");

console.log(`\nTasks ranked by similarity to "${query}":`);
tasks
  .map((task, i) => ({ task, score: cosine(queryVector, taskVectors[i]) }))
  .sort((a, b) => b.score - a.score)
  .forEach(({ task, score }) => console.log(`  ${score.toFixed(3)}  ${task}`));
