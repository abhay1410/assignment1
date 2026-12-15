import { openConfiguredActivityStore } from "./activity-config.ts";
import { createTaskServer } from "./app.ts";
import { addressRateLimitPolicy, rateLimitPolicyFromEnv, rateLimitPolicy } from "./rate-limit.ts";
import { openConfiguredDatabase } from "./database-config.ts";
import { createLocalEmbedder } from "./embeddings.ts";
import { createGroqTaskParser } from "./smart-add.ts";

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
    console.info("diagnostics " + JSON.stringify({
      at: new Date().toISOString(),
      cpuPercent: Math.round((used.user + used.system) / 10_000),
      eventLoopDelayP99Ms: Math.round(loopDelay.percentile(99) / 1e5) / 10,
      pool: database.poolStats?.(),
    }));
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
    console.error("Could not close the task database.");
  }
  try {
    await activity?.close();
  } catch {
    console.error("Could not close the activity database.");
  }
});

const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST ?? "127.0.0.1";
server.listen(port, host, () => {
  console.log(`Task database: ${database.dialect === "postgres" ? "PostgreSQL" : "SQLite"}`);
  console.log(`Activity feed: ${activity ? "MongoDB" : "off (set MONGODB_URL to turn it on)"}`);
  console.log(`Task API listening at http://${host}:${port}`);
});
