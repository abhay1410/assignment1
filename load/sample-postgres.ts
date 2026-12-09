// Watches PostgreSQL while a load test runs, to find what requests wait on.
//
//   node load/sample-postgres.ts --database postgres://...@127.0.0.1:55432/tracker_load --seconds 40 --label diag-250
//
// Every 500 ms it records what each of the app's connections is doing (running, idle, idle in a
// transaction) and, if waiting, on what, plus which statements are stuck waiting for a lock. At
// the end it adds the table write statistics and pg_stat_statements' time per statement (when the
// extension is loaded), and saves everything to load/results/<label>-postgres.json.

import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";

const { values: options } = parseArgs({
  options: {
    database: { type: "string" },
    seconds: { type: "string", default: "40" },
    label: { type: "string", default: "diag" },
  },
});
if (!options.database) throw new Error("Pass --database with the load test database's URL.");

const client = new pg.Client({ connectionString: options.database });
await client.connect();
await client.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements").catch(() => {});
const hasStatements = await client.query("SELECT pg_stat_statements_reset()").then(() => true, () => false);

const tableStats = () => client.query(`
  SELECT relname, n_tup_ins, n_tup_upd, n_tup_hot_upd, n_tup_del, n_live_tup, n_dead_tup
  FROM pg_stat_user_tables ORDER BY relname`).then((result) => result.rows);
const tablesBefore = await tableStats();

const states = new Map<string, number>();
const lockWaits = new Map<string, number>();
let samples = 0;
const until = Date.now() + Number(options.seconds) * 1000;
while (Date.now() < until) {
  const activity = await client.query(`
    SELECT state, wait_event_type, wait_event, left(regexp_replace(query, '\\s+', ' ', 'g'), 90) AS query
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`);
  samples++;
  for (const row of activity.rows) {
    const what = row.state === "active" && row.wait_event_type
      ? `active, waiting on ${row.wait_event_type}:${row.wait_event}`
      : String(row.state);
    states.set(what, (states.get(what) ?? 0) + 1);
    if (row.wait_event_type === "Lock") lockWaits.set(row.query, (lockWaits.get(row.query) ?? 0) + 1);
  }
  await sleep(500);
}

const tablesAfter = await tableStats();
const tableChanges = tablesAfter.map((after) => {
  const before = tablesBefore.find((row) => row.relname === after.relname) ?? {};
  const delta = (column: string) => Number(after[column]) - Number(before[column] ?? 0);
  return {
    table: after.relname,
    inserted: delta("n_tup_ins"), updated: delta("n_tup_upd"), hotUpdated: delta("n_tup_hot_upd"), deleted: delta("n_tup_del"),
    liveRows: Number(after.n_live_tup), deadRows: Number(after.n_dead_tup),
  };
}).filter((row) => row.inserted + row.updated + row.deleted > 0);

const statements = hasStatements ? (await client.query(`
  SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 110) AS query, calls,
    round(total_exec_time::numeric, 1) AS total_ms, round(mean_exec_time::numeric, 3) AS mean_ms,
    round(max_exec_time::numeric, 1) AS max_ms
  FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  ORDER BY total_exec_time DESC LIMIT 12`)).rows : [];
await client.end();

const perSample = (count: number) => Math.round((count / samples) * 10) / 10;
const summary = {
  label: options.label,
  samples,
  // Average number of the app's connections in each state at any moment.
  connections: Object.fromEntries([...states].sort((a, b) => b[1] - a[1]).map(([state, count]) => [state, perSample(count)])),
  // Average number of connections stuck waiting for a lock, by the statement that is waiting.
  waitingForLocks: Object.fromEntries([...lockWaits].sort((a, b) => b[1] - a[1]).map(([query, count]) => [query, perSample(count)])),
  tableChanges,
  slowestStatementsByTotalTime: statements,
};
const file = new URL(`./results/${options.label}-postgres.json`, import.meta.url);
await writeFile(file, JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify({ connections: summary.connections, waitingForLocks: summary.waitingForLocks }, null, 2));
console.log(`Saved ${fileURLToPath(file)}`);
