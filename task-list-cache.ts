import type { DatabaseRow } from "./database.ts";

export type TaskListQuery = [userId: number, status: string | null, limit: number, offset: number];

const ttlMs = 30_000;
const maxCachedLists = 256;

type CachedList = { userId: number; tasks: DatabaseRow[]; expiresAt: number };
type PendingList = { userId: number; result: Promise<DatabaseRow[]>; invalidated: boolean };

export function createTaskListCache(now = () => performance.now()) {
  const cached = new Map<string, CachedList>();
  const pending = new Map<string, PendingList>();

  return {
    async read(query: TaskListQuery, load: () => Promise<DatabaseRow[]>) {
      const [userId] = query;
      const key = JSON.stringify(query);

      for (;;) {
        const entry = cached.get(key);
        if (entry && entry.expiresAt > now()) {
          return { tasks: entry.tasks, cacheStatus: "HIT" as const };
        }
        cached.delete(key);

        let current = pending.get(key);
        if (!current) {
          current = { userId, result: Promise.resolve().then(load), invalidated: false };
          pending.set(key, current);
        }

        let tasks;
        try {
          tasks = await current.result;
        } catch (error) {
          if (pending.get(key) === current) pending.delete(key);
          throw error;
        }

        // A write can commit while a database read is in progress. Reload the updated list.
        if (current.invalidated) continue;
        if (pending.get(key) === current) {
          pending.delete(key);
          cached.set(key, { userId, tasks, expiresAt: now() + ttlMs });
          if (cached.size > maxCachedLists) {
            const oldestKey = cached.keys().next().value;
            if (oldestKey !== undefined) cached.delete(oldestKey);
          }
        }
        return { tasks, cacheStatus: "MISS" as const };
      }
    },

    invalidate(userId: number) {
      for (const [key, entry] of cached) {
        if (entry.userId === userId) cached.delete(key);
      }
      for (const [key, entry] of pending) {
        if (entry.userId === userId) {
          entry.invalidated = true;
          pending.delete(key);
        }
      }
    },
  };
}
