import { embeddingDimensions, type Embedder } from "../embeddings.ts";

// Words in the same group share one dimension, so the fake "understands" that they mean
// similar things. Real models learn this; here it is written down so tests are predictable.
const conceptGroups = [
  ["fix", "repair", "sink", "plumber", "leak", "leaking", "tap", "pipe"],
  ["buy", "milk", "bread", "grocery", "groceries", "shop", "shopping"],
  ["dentist", "doctor", "teeth", "tooth", "appointment"],
];
const conceptOf = new Map(conceptGroups.flatMap((words, dimension) => words.map((word) => [word, dimension])));

// Any other word lands on a fixed dimension picked by a simple hash of its letters.
function hashDimension(word: string) {
  let hash = 2166136261;
  for (const character of word) {
    hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  }
  return conceptGroups.length + ((hash >>> 0) % (embeddingDimensions - conceptGroups.length));
}

/** Same text in, same 384 numbers out, every time. No model, no download. */
export function fakeEmbed(text: string) {
  const vector = new Array<number>(embeddingDimensions).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    vector[conceptOf.get(word) ?? hashDimension(word)] += 1;
  }
  const length = Math.hypot(...vector);
  return length === 0 ? vector : vector.map((value) => value / length);
}

/** A fake Embedder that also records every batch it was asked to embed. */
export function createFakeEmbedder(): Embedder & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async embed(texts) {
      calls.push(texts);
      return texts.map(fakeEmbed);
    },
  };
}
