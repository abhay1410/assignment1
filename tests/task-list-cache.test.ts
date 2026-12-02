import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseRow } from "../database.ts";
import { createTaskListCache, type TaskListQuery } from "../task-list-cache.ts";

const query: TaskListQuery = [1, null, 10, 0];

test("Task list cache expires after 30 seconds and evicts the oldest list at capacity", async () => {
  let time = 0;
  const cache = createTaskListCache(() => time);
  const load = async () => [{ id: 1 }];

  assert.equal((await cache.read(query, load)).cacheStatus, "MISS");
  time = 29_999;
  assert.equal((await cache.read(query, load)).cacheStatus, "HIT");
  time = 30_000;
  assert.equal((await cache.read(query, load)).cacheStatus, "MISS");

  for (let offset = 1; offset <= 256; offset++) {
    await cache.read([1, null, 10, offset], load);
  }
  assert.equal((await cache.read([1, null, 10, 256], load)).cacheStatus, "HIT");
  assert.equal((await cache.read(query, load)).cacheStatus, "MISS");
});

test("Ten simultaneous cache misses share one task list load", async () => {
  const cache = createTaskListCache();
  const result = Promise.withResolvers<DatabaseRow[]>();
  let loads = 0;
  const load = () => { loads++; return result.promise; };

  const reads = Array.from({ length: 10 }, () => cache.read(query, load));
  result.resolve([{ id: 1 }]);
  const responses = await Promise.all(reads);
  assert.equal(loads, 1);
  assert.ok(responses.every((response) => response.cacheStatus === "MISS"));
  assert.equal((await cache.read(query, load)).cacheStatus, "HIT");
});

test("A read started before invalidation cannot put stale tasks back into the cache", async () => {
  const cache = createTaskListCache();
  const beforeWrite = Promise.withResolvers<DatabaseRow[]>();
  const afterWrite = Promise.withResolvers<DatabaseRow[]>();
  let loads = 0;
  const load = () => (++loads === 1 ? beforeWrite.promise : afterWrite.promise);

  const earlierRead = cache.read(query, load);
  cache.invalidate(query[0]);
  const nextRead = cache.read(query, load);

  const updatedTasks = [{ id: 1, title: "Updated" }];
  afterWrite.resolve(updatedTasks);
  assert.deepEqual((await nextRead).tasks, updatedTasks);
  beforeWrite.resolve([{ id: 1, title: "Stale" }]);
  assert.deepEqual((await earlierRead).tasks, updatedTasks);
  assert.deepEqual(await cache.read(query, load), { cacheStatus: "HIT", tasks: updatedTasks });
  assert.equal(loads, 2);
});
