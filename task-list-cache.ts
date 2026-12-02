import type { DatabaseRow } from "./database.ts";

export type TaskListQuery = [userId: number, status: string | null, limit: number, offset: number];

const ttlMs = 30_000;
const maxCachedLists = 256;

type CachedList = { userId: number; tasks: DatabaseRow[]; expiresAt: number };
type PendingList = { result: Promise<DatabaseRow[]>; invalidated: boolean };

export function createTaskListCache(now = () => performance.now()) {
  const cached = new Map<string, CachedList>();
  const pending = new Map<string, PendingList>();
  const keysByUser = new Map<number, Set<string>>();

  function trackKey(userId: number, key: string) {
    let keys = keysByUser.get(userId);
    if (!keys) {
      keys = new Set();
      keysByUser.set(userId, keys);
    }
    keys.add(key);
  }

  function forgetKey(userId: number, key: string) {
    const keys = keysByUser.get(userId);
    keys?.delete(key);
    if (keys?.size === 0) keysByUser.delete(userId);
  }

  return {
    async read(query: TaskListQuery, load: () => Promise<DatabaseRow[]>) {
      const [userId] = query;
      const key = JSON.stringify(query);

      for (;;) {
        const entry = cached.get(key);
        if (entry && entry.expiresAt > now()) {
          return { tasks: entry.tasks, cacheStatus: "HIT" as const };
        }
        if (entry) {
          cached.delete(key);
          forgetKey(userId, key);
        }

        let current = pending.get(key);
        if (!current) {
          current = { result: Promise.resolve().then(load), invalidated: false };
          pending.set(key, current);
          trackKey(userId, key);
        }

        let tasks: DatabaseRow[];
        try {
          tasks = await current.result;
        } catch (error) {
          if (pending.get(key) === current) {
            pending.delete(key);
            forgetKey(userId, key);
          }
          throw error;
        }

        // A write can commit while a database read is in progress. Reload the updated list.
        if (current.invalidated) continue;
        if (pending.get(key) === current) {
          pending.delete(key);
          cached.set(key, { userId, tasks, expiresAt: now() + ttlMs });
          if (cached.size > maxCachedLists) {
            const oldest = cached.entries().next().value;
            if (oldest) {
              const [oldestKey, oldestEntry] = oldest;
              cached.delete(oldestKey);
              forgetKey(oldestEntry.userId, oldestKey);
            }
          }
        }
        return { tasks, cacheStatus: "MISS" as const };
      }
    },

    invalidate(userId: number) {
      const keys = keysByUser.get(userId);
      if (!keys) return;
      for (const key of keys) {
        cached.delete(key);
        const entry = pending.get(key);
        if (entry) {
          entry.invalidated = true;
          pending.delete(key);
        }
      }
      keysByUser.delete(userId);
    },
  };
}
