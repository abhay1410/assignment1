// GET /metrics: the numbers that say how this system is doing, in Prometheus text format.
//
// Two kinds of numbers:
//  - Counted by this process as requests happen: requests by route and status class, a latency
//    histogram per route, task-list cache hits and misses. They start at 0 when the process starts
//    (Prometheus expects that of a counter and handles the reset).
//  - Read from the databases when /metrics is asked: jobs by type and status, how late the oldest
//    waiting job is, the activity outbox, tasks search cannot index, totals. Those queries are
//    cheap counts, and the answer is reused for 10 seconds, so a scraper asking often cannot turn
//    /metrics into load. If the database does not answer, /metrics still answers, with
//    tracker_database_up 0 and the in-process numbers.

import type { ActivityStore } from "./activity.ts";
import type { TaskDatabase } from "./database.ts";

/** Upper bounds of the latency buckets, in milliseconds (reported in seconds, as Prometheus does). */
export const latencyBucketsMs = [5, 10, 25, 50, 100, 250, 500, 1000] as const;
const gaugeCacheMs = 10_000;
const databaseTimeoutMs = 2_000;

type Histogram = { buckets: number[]; sum: number; count: number };

const escapeLabel = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const labels = (pairs: Record<string, string>) =>
  `{${Object.entries(pairs).map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(",")}}`;
const number = (value: unknown) => Number(value ?? 0) || 0;

export function statusClass(status: number) {
  return `${Math.floor(status / 100)}xx`;
}

export function createMetrics({ database, activity, now = Date.now }: { database: TaskDatabase; activity?: ActivityStore; now?: () => number }) {
  const startedAt = now();
  const requests = new Map<string, number>(); // "method route class" -> count
  const latency = new Map<string, Histogram>(); // route -> histogram
  const cache = { hit: 0, miss: 0 };
  let gauges: { at: number; text: Promise<string> } | undefined;

  function observeRequest(method: string, route: string, status: number, durationMs: number) {
    const key = JSON.stringify([method, route, statusClass(status)]);
    requests.set(key, (requests.get(key) ?? 0) + 1);
    let histogram = latency.get(route);
    if (!histogram) {
      histogram = { buckets: latencyBucketsMs.map(() => 0), sum: 0, count: 0 };
      latency.set(route, histogram);
    }
    // Each bucket counts requests at or under its bound: a 30 ms request is in 50, 100, ... 1000.
    latencyBucketsMs.forEach((bound, index) => { if (durationMs <= bound) histogram.buckets[index]++; });
    histogram.sum += durationMs / 1000;
    histogram.count++;
  }

  function observeCache(hit: boolean) {
    cache[hit ? "hit" : "miss"]++;
  }

  function processText() {
    const lines: string[] = [];
    lines.push("# HELP http_requests_total Requests answered, by method, route and status class.");
    lines.push("# TYPE http_requests_total counter");
    for (const [key, count] of [...requests].sort()) {
      const [method, route, status] = JSON.parse(key) as string[];
      lines.push(`http_requests_total${labels({ method, route, status })} ${count}`);
    }
    lines.push("# HELP http_request_duration_seconds How long requests took, by route.");
    lines.push("# TYPE http_request_duration_seconds histogram");
    for (const [route, histogram] of [...latency].sort(([a], [b]) => a.localeCompare(b))) {
      latencyBucketsMs.forEach((bound, index) => {
        lines.push(`http_request_duration_seconds_bucket${labels({ route, le: String(bound / 1000) })} ${histogram.buckets[index]}`);
      });
      lines.push(`http_request_duration_seconds_bucket${labels({ route, le: "+Inf" })} ${histogram.count}`);
      lines.push(`http_request_duration_seconds_sum${labels({ route })} ${histogram.sum.toFixed(6)}`);
      lines.push(`http_request_duration_seconds_count${labels({ route })} ${histogram.count}`);
    }
    lines.push("# HELP tracker_task_list_cache_total Task list reads, answered from the cache (hit) or the database (miss).");
    lines.push("# TYPE tracker_task_list_cache_total counter");
    lines.push(`tracker_task_list_cache_total{result="hit"} ${cache.hit}`);
    lines.push(`tracker_task_list_cache_total{result="miss"} ${cache.miss}`);
    lines.push("# HELP process_uptime_seconds Seconds since this process started.");
    lines.push("# TYPE process_uptime_seconds gauge");
    lines.push(`process_uptime_seconds ${Math.round((now() - startedAt) / 1000)}`);
    lines.push("# HELP process_resident_memory_bytes Memory the process holds.");
    lines.push("# TYPE process_resident_memory_bytes gauge");
    lines.push(`process_resident_memory_bytes ${process.memoryUsage.rss()}`);
    const pool = database.poolStats?.();
    if (pool) {
      lines.push("# HELP tracker_db_pool_connections PostgreSQL pool: connections open and idle, and queries waiting for one.");
      lines.push("# TYPE tracker_db_pool_connections gauge");
      for (const state of ["max", "open", "idle", "waiting"] as const) {
        lines.push(`tracker_db_pool_connections${labels({ state })} ${pool[state]}`);
      }
    }
    return lines;
  }

  async function readGauges() {
    const nowIso = new Date(now()).toISOString();
    const since24h = new Date(now() - 86_400_000).toISOString();
    const [jobs, lateJobs, outbox, lateOutbox, search, totals, errors] = await Promise.all([
      database.query("SELECT type, status, COUNT(*) AS total FROM jobs GROUP BY type, status ORDER BY type, status"),
      // How late is the oldest job that should already have run? The best "is the worker keeping up?" number.
      database.query(`SELECT type, MIN(run_at) AS oldest FROM jobs
        WHERE status IN ('pending', 'failed') AND run_at <= $1 GROUP BY type ORDER BY type`, [nowIso]),
      database.query("SELECT status, COUNT(*) AS total FROM activity_outbox GROUP BY status ORDER BY status"),
      database.query("SELECT MIN(run_at) AS oldest FROM activity_outbox WHERE status IN ('pending', 'failed') AND run_at <= $1", [nowIso]),
      // The same test search uses for index_failed: no vector, and no embedding job still trying.
      database.query(`SELECT COUNT(*) AS not_embedded,
          COALESCE(SUM(CASE WHEN NOT EXISTS (
            SELECT 1 FROM jobs WHERE jobs.task_id = tasks.id AND jobs.type = 'embed_task'
              AND jobs.status IN ('pending', 'running', 'failed')
          ) THEN 1 ELSE 0 END), 0) AS index_failed
        FROM tasks WHERE embedding IS NULL`),
      database.query(`SELECT
          (SELECT COUNT(*) FROM users) AS users,
          (SELECT COUNT(*) FROM tasks) AS tasks,
          (SELECT COUNT(*) FROM tasks WHERE remind_at IS NOT NULL) AS tasks_with_reminder,
          (SELECT COUNT(*) FROM deliveries) AS reminders_delivered`),
      database.query("SELECT COUNT(*) AS total FROM error_events WHERE at >= $1", [since24h]),
    ]);
    const lines: string[] = [];
    lines.push("# HELP tracker_jobs Background jobs by type and status. Queue depth is pending + running + failed.");
    lines.push("# TYPE tracker_jobs gauge");
    for (const row of jobs) lines.push(`tracker_jobs${labels({ type: String(row.type), status: String(row.status) })} ${number(row.total)}`);
    lines.push("# HELP tracker_jobs_dead Jobs that used up their attempts and will not run again.");
    lines.push("# TYPE tracker_jobs_dead gauge");
    lines.push(`tracker_jobs_dead ${jobs.filter((row) => row.status === "dead").reduce((sum, row) => sum + number(row.total), 0)}`);
    lines.push("# HELP tracker_jobs_oldest_due_seconds How long the oldest job that is due has been waiting, by type. 0: nothing is late.");
    lines.push("# TYPE tracker_jobs_oldest_due_seconds gauge");
    for (const type of ["task_reminder", "embed_task"]) {
      const oldest = lateJobs.find((row) => row.type === type)?.oldest;
      lines.push(`tracker_jobs_oldest_due_seconds${labels({ type })} ${oldest ? Math.max(0, Math.round((now() - Date.parse(String(oldest))) / 1000)) : 0}`);
    }
    lines.push("# HELP tracker_activity_outbox Activity events in the outbox by status. Backlog is pending + running + failed.");
    lines.push("# TYPE tracker_activity_outbox gauge");
    for (const row of outbox) lines.push(`tracker_activity_outbox${labels({ status: String(row.status) })} ${number(row.total)}`);
    lines.push("# HELP tracker_activity_outbox_oldest_due_seconds How long the oldest due outbox event has waited to be copied to MongoDB.");
    lines.push("# TYPE tracker_activity_outbox_oldest_due_seconds gauge");
    const oldestOutbox = lateOutbox[0]?.oldest;
    lines.push(`tracker_activity_outbox_oldest_due_seconds ${oldestOutbox ? Math.max(0, Math.round((now() - Date.parse(String(oldestOutbox))) / 1000)) : 0}`);
    lines.push("# HELP tracker_search_tasks_not_embedded Tasks without a vector yet: search leaves them out.");
    lines.push("# TYPE tracker_search_tasks_not_embedded gauge");
    lines.push(`tracker_search_tasks_not_embedded ${number(search[0]?.not_embedded)}`);
    lines.push("# HELP tracker_search_index_failed Tasks without a vector and no embedding job still trying: search will never find them.");
    lines.push("# TYPE tracker_search_index_failed gauge");
    lines.push(`tracker_search_index_failed ${number(search[0]?.index_failed)}`);
    const [total] = totals;
    for (const [name, help] of [
      ["users", "Accounts."], ["tasks", "Tasks."], ["tasks_with_reminder", "Tasks with a reminder time."],
      ["reminders_delivered", "Reminders the worker has delivered."],
    ] as const) {
      lines.push(`# HELP tracker_${name} ${help}`);
      lines.push(`# TYPE tracker_${name} gauge`);
      lines.push(`tracker_${name} ${number(total?.[name])}`);
    }
    lines.push("# HELP tracker_error_events_24h Errors stored in error_events in the last 24 hours (GET /admin/errors).");
    lines.push("# TYPE tracker_error_events_24h gauge");
    lines.push(`tracker_error_events_24h ${number(errors[0]?.total)}`);
    if (activity?.count) {
      let events: number | undefined;
      try {
        events = await activity.count();
      } catch {
        events = undefined; // MongoDB down: the feed's own problem, not a reason to fail /metrics
      }
      lines.push("# HELP tracker_activity_events Activity events in MongoDB (an estimate from collection metadata). Absent when MongoDB did not answer.");
      lines.push("# TYPE tracker_activity_events gauge");
      if (events !== undefined) lines.push(`tracker_activity_events ${events}`);
    }
    return lines.join("\n");
  }

  async function databaseText() {
    if (!gauges || now() - gauges.at >= gaugeCacheMs) {
      const text = Promise.race([
        readGauges(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), databaseTimeoutMs).unref()),
      ]);
      gauges = { at: now(), text };
      // A failed read is not reused: the next scrape tries again.
      text.catch(() => { if (gauges?.text === text) gauges = undefined; });
    }
    try {
      return `${await gauges.text}\n# HELP tracker_database_up 1 if the database answered the queries above.\n# TYPE tracker_database_up gauge\ntracker_database_up 1`;
    } catch {
      return "# HELP tracker_database_up 1 if the database answered the queries above.\n# TYPE tracker_database_up gauge\ntracker_database_up 0";
    }
  }

  return {
    observeRequest,
    observeCache,
    async render() {
      return `${processText().join("\n")}\n${await databaseText()}\n`;
    },
  };
}
