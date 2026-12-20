import { openConfiguredActivityStore } from "./activity-config.ts";
import { createTaskServer } from "./app.ts";
import { addressRateLimitPolicy, rateLimitPolicyFromEnv, rateLimitPolicy } from "./rate-limit.ts";
import { openConfiguredDatabase } from "./database-config.ts";
import { createLocalEmbedder } from "./embeddings.ts";
import { createGroqTaskParser } from "./smart-add.ts";
import { logger } from "./log.ts";

const database = await openConfiguredDatabase();
// The activity feed's own database (MongoDB). Optional: without MONGODB_URL the feed is off.
const activity = openConfiguredActivityStore();
const server = createTaskServer(database, createGroqTaskParser(process.env.GROQ_API_KEY), process.env.COOKIE_SECURE === "1", {
  cacheEnabled: process.env.TASKS_CACHE !== "0",
  // Loads the model on the first search, then keeps it in memory.
  embedder: createLocalEmbedder(),
  activity: activity?.store,
  // Behind a load balancer (Render), set TRUST_PROXY_HOPS so the per-address API limit sees real addresses.
  trustProxyHops: Number(process.env.TRUST_PROXY_HOPS ?? 0) || 0,
  // Only for load tests on your own machine ("Load testing" in the README): raise, never remove.
  keyRateLimit: rateLimitPolicyFromEnv(process.env.API_KEY_RATE_LIMIT, rateLimitPolicy),
  addressRateLimit: rateLimitPolicyFromEnv(process.env.API_ADDRESS_RATE_LIMIT, addressRateLimitPolicy),
  // GET /admin/errors needs this as a bearer token; without it the endpoint does not exist.
  adminToken: process.env.ADMIN_TOKEN || undefined,
  publicUrl: process.env.PUBLIC_URL || undefined,
  // /readyz calls the worker "behind" past this many seconds of delay on a due job (default 300).
  maxJobDelaySeconds: Number(process.env.READY_MAX_JOB_DELAY_SECONDS) || undefined,
});

// Load test diagnostics ("Load testing" in the README): once a second, how busy the process and
// its database pool are. Off unless asked for.
if (process.env.LOAD_DIAGNOSTICS === "1") {
  const { monitorEventLoopDelay } = await import("node:perf_hooks");
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  let cpu = process.cpuUsage();
  setInterval(() => {
    const used = process.cpuUsage(cpu);
    cpu = process.cpuUsage();
    logger.info("diagnostics", {
      cpuPercent: Math.round((used.user + used.system) / 10_000),
      eventLoopDelayP99Ms: Math.round(loopDelay.percentile(99) / 1e5) / 10,
      pool: database.poolStats?.(),
    });
    loopDelay.reset();
  }, 1_000).unref();
}

function stop() {
  if (!server.listening) return;
  server.closeTaskSockets();
  server.close();
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

server.once("close", async () => {
  try {
    await database.close();
  } catch {
    logger.error("Could not close the task database");
  }
  try {
    await activity?.close();
  } catch {
    logger.error("Could not close the activity database");
  }
});

const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST ?? "127.0.0.1";
server.listen(port, host, () => {
  logger.info("Task API listening", {
    url: `http://${host}:${port}`, database: database.dialect, activity_feed: activity ? "mongodb" : "off (set MONGODB_URL to turn it on)",
  });
});
