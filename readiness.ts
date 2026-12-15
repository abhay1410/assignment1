// GET /readyz: can this instance do its job right now? (GET /healthz only says the process is alive.)
//
// Three checks, at the same time, each given at most a second:
//  - database: a trivial query on the task database. Essential: without it no task request can
//    succeed, so a failure makes /readyz answer 503 and an orchestrator stops sending traffic here.
//  - activity_feed (only with MONGODB_URL): a ping to MongoDB. Not essential: only the feed needs it,
//    and task writes queue their events in the outbox meanwhile. Reported, answer stays 200.
//  - worker: how long the oldest job or outbox event that is due has waited. Not essential for
//    this instance to answer requests, and taking it out of rotation would not make the worker
//    catch up. Reported as "behind" past READY_MAX_JOB_DELAY_SECONDS (default 300), answer stays 200.
//
// The answer says which checks failed and how long each took, never an error's text (which can
// carry host names), and nothing is cached: an orchestrator calls it every few seconds, and a
// cached "ready" is exactly the wrong answer while the database is down.

import type { ActivityStore } from "./activity.ts";
import type { TaskDatabase } from "./database.ts";

const checkTimeoutMs = 1_000;

type Check = { ok: boolean; ms: number; reason?: "timeout" | "error" | "behind"; essential: boolean; [extra: string]: unknown };

async function timed(essential: boolean, work: () => Promise<Record<string, unknown> | void>): Promise<Check> {
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const extra = await Promise.race([
      work(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), checkTimeoutMs); }),
    ]);
    return { ok: true, essential, ms: Math.round(performance.now() - started), ...extra };
  } catch (error) {
    const reason = error instanceof Error && error.message === "timeout" ? "timeout" : "error";
    return { ok: false, essential, reason, ms: Math.round(performance.now() - started) };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkReadiness(
  { database, activity, now = Date.now, maxJobDelaySeconds = 300 }:
    { database: TaskDatabase; activity?: ActivityStore; now?: () => number; maxJobDelaySeconds?: number },
) {
  const nowIso = new Date(now()).toISOString();
  const [databaseCheck, activityCheck, workerCheck] = await Promise.all([
    timed(true, async () => { await database.query("SELECT 1 AS ok"); }),
    activity?.ping ? timed(false, () => activity.ping!()) : undefined,
    timed(false, async () => {
      const [row] = await database.query(`SELECT
          (SELECT MIN(run_at) FROM jobs WHERE status IN ('pending', 'failed') AND run_at <= $1) AS jobs,
          (SELECT MIN(run_at) FROM activity_outbox WHERE status IN ('pending', 'failed') AND run_at <= $1) AS outbox`, [nowIso]);
      const ages = [row?.jobs, row?.outbox].filter(Boolean).map((at) => Math.max(0, Math.round((now() - Date.parse(String(at))) / 1000)));
      return { oldest_due_seconds: ages.length ? Math.max(...ages) : 0 };
    }).then((check): Check =>
      // Behind is a finding, not a failed check: the query worked and says work is piling up.
      check.ok && Number(check.oldest_due_seconds) > maxJobDelaySeconds ? { ...check, ok: false, reason: "behind" } : check),
  ]);
  const checks: Record<string, Check> = { database: databaseCheck, worker: workerCheck };
  if (activityCheck) checks.activity_feed = activityCheck;
  const essentialDown = Object.values(checks).some((check) => check.essential && !check.ok);
  const anyDown = Object.values(checks).some((check) => !check.ok);
  return {
    status: essentialDown ? "not_ready" : anyDown ? "degraded" : "ready",
    httpStatus: essentialDown ? 503 : 200,
    checks,
  };
}
