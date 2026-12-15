// Load test for the public API: acts like real API clients and measures what they experience.
//
//   node load/api-load.ts --url http://127.0.0.1:8130 --connections 10,50,100,250 --duration 30 --label before
//
// Setup mints a key the way a developer would (sign up, sign in, POST /api/keys), seeds a few
// tasks, then every client loops through mostly reads with some writes. Each --connections value
// is one stage. Results are printed as a table and saved to load/results/<label>.json.
//
// Against anything but this machine, setup does not create accounts: pass a key you made yourself
// in LOAD_API_KEY (an environment variable, so it stays out of your shell history and the repo).

import autocannon from "autocannon";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8130" },
    connections: { type: "string", default: "10" },
    duration: { type: "string", default: "30" },
    label: { type: "string", default: "run" },
    warmup: { type: "string", default: "5" },
    seed: { type: "string", default: "20" },
    // Total requests per second across all clients (0 = as fast as they can). For a remote server.
    rate: { type: "string", default: "0" },
  },
});

const baseUrl = options.url.replace(/\/$/, "");
const stages = options.connections.split(",").map(Number);
const durationSeconds = Number(options.duration);
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(baseUrl);

// ---- Setup: a key, like a developer would get one ------------------------------------------

async function call(method: string, path: string, { body, cookie, key }: { body?: object; cookie?: string; key?: string } = {}) {
  const response = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: body && JSON.stringify(body),
  });
  return response;
}

async function mintKey() {
  if (process.env.LOAD_API_KEY) return process.env.LOAD_API_KEY;
  if (!isLocal) throw new Error("Against a remote server, make a key on its API keys page and pass it in LOAD_API_KEY.");
  // A throwaway account per run, so runs never see each other's tasks.
  const credentials = { email: `load-${randomUUID()}@example.test`, password: `load-${randomUUID()}` };
  const signup = await call("POST", "/auth/signup", { body: credentials });
  if (signup.status !== 201) throw new Error(`Sign-up failed with ${signup.status}`);
  const login = await call("POST", "/auth/login", { body: credentials });
  const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) throw new Error(`Sign-in failed with ${login.status}`);
  const minted = await call("POST", "/api/keys", { cookie, body: { name: "Load test", scopes: ["tasks:read", "tasks:write"] } });
  if (minted.status !== 201) throw new Error(`Minting a key failed with ${minted.status}`);
  return (await minted.json()).key as string;
}

const key = await mintKey();
// The very first request also tells us about a cold start: on Render's free plan an idle service
// sleeps, and the first request after that waits for it to boot.
const probeStarted = performance.now();
const probe = await call("GET", "/api/v1/tasks", { key });
await probe.arrayBuffer();
const firstRequestMs = Math.round(performance.now() - probeStarted);
console.log(`First request: ${firstRequestMs} ms (${probe.status})`);
const keyLimit = Number(probe.headers.get("x-ratelimit-limit"));
if (probe.status !== 200) throw new Error(`The key does not work: ${probe.status}`);
if (isLocal) {
  // A realistic account: a handful of tasks to list. (Remotely we leave the account as it is.)
  for (let n = 1; n <= Number(options.seed); n++) {
    await call("POST", "/api/v1/tasks", { key, body: { title: `Seeded task ${n}`, description: "Made by the load test setup" } });
  }
}
console.log(`Key ready. Per-key burst limit: ${keyLimit}${keyLimit <= 10 ? " (the default: expect 429s, they are counted)" : " (raised for this local test)"}`);

// ---- What one client does, over and over ---------------------------------------------------
// 20 requests per loop: 17 list reads (85%), then create, rename and delete one task of its own
// (15% writes). Deleting what it made keeps the list the same size for the whole run, so a later
// stage is not slower just because the account grew.

type Context = { taskId?: number };
const list = { method: "GET" as const, path: "/api/v1/tasks" };
const requests = [
  ...Array(6).fill(list),
  {
    method: "POST" as const,
    path: "/api/v1/tasks",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Load test task", description: "Created during a load test" }),
    onResponse: (status: number, body: string, context: Context) => {
      context.taskId = status === 201 ? JSON.parse(body).id : undefined;
    },
  },
  ...Array(6).fill(list),
  {
    method: "PATCH" as const,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "in_progress" }),
    // No task (the create was refused, say by a 429): start the loop again.
    setupRequest: (request: object, context: Context) => context.taskId ? { ...request, path: `/api/v1/tasks/${context.taskId}` } : null,
  },
  ...Array(5).fill(list),
  {
    method: "DELETE" as const,
    setupRequest: (request: object, context: Context) => context.taskId ? { ...request, path: `/api/v1/tasks/${context.taskId}` } : null,
  },
];

// ---- Running a stage and summarising it ----------------------------------------------------

function percentile(sorted: number[], q: number) {
  return sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}
const round = (value: number) => Math.round(value * 10) / 10;

async function runStage(connections: number, seconds: number) {
  const latencies: number[] = [];
  const statuses: Record<string, number> = {};
  const cpuBefore = process.cpuUsage();
  const started = performance.now();
  const instance = autocannon({
    url: baseUrl,
    connections,
    duration: seconds,
    timeout: 10,
    headers: { Authorization: `Bearer ${key}` },
    requests,
    ...(Number(options.rate) > 0 ? { overallRate: Number(options.rate) } : {}),
  });
  // Every response, timed by autocannon from request sent to response complete.
  instance.on("response", (_client: unknown, statusCode: number, _bytes: number, responseTime: number) => {
    latencies.push(responseTime);
    statuses[statusCode] = (statuses[statusCode] ?? 0) + 1;
  });
  const result = await instance;
  const elapsed = (performance.now() - started) / 1000;
  const cpu = process.cpuUsage(cpuBefore);
  latencies.sort((a, b) => a - b);
  const responses = latencies.length;
  const failed = Object.entries(statuses).filter(([code]) => Number(code) >= 400 && code !== "429").reduce((sum, [, n]) => sum + n, 0);
  const socketErrors = result.errors + result.timeouts;
  return {
    connections,
    seconds: round(elapsed),
    responses,
    requestsPerSecond: round(responses / elapsed),
    latencyMs: {
      p50: round(percentile(latencies, 0.5)),
      p95: round(percentile(latencies, 0.95)),
      p99: round(percentile(latencies, 0.99)),
      max: round(latencies.at(-1) ?? 0),
      mean: round(latencies.reduce((sum, value) => sum + value, 0) / Math.max(1, responses)),
    },
    statuses,
    rateLimited: statuses["429"] ?? 0,
    // Errors: 4xx/5xx other than 429, plus requests that never got an answer.
    errorRate: round((100 * (failed + socketErrors)) / Math.max(1, responses + socketErrors)),
    socketErrors,
    // How busy the load generator itself was (100 = one full CPU core). Near 100, the client is
    // the bottleneck and the numbers say nothing about the server.
    clientCpuPercent: round((100 * (cpu.user + cpu.system)) / 1e6 / elapsed),
  };
}

if (Number(options.warmup) > 0) {
  console.log(`Warming up for ${options.warmup} s (not recorded)...`);
  await runStage(stages[0], Number(options.warmup));
}

const results = [];
for (const connections of stages) {
  console.log(`Stage: ${connections} clients for ${durationSeconds} s...`);
  const stage = await runStage(connections, durationSeconds);
  results.push(stage);
  console.log(`  ${stage.requestsPerSecond} req/s, p50 ${stage.latencyMs.p50} ms, p95 ${stage.latencyMs.p95} ms, ` +
    `p99 ${stage.latencyMs.p99} ms, errors ${stage.errorRate}%, 429s ${stage.rateLimited}, client CPU ${stage.clientCpuPercent}%`);
  await sleep(3_000); // let queues drain between stages
}

console.log("\n| Clients | Req/s | p50 (ms) | p95 (ms) | p99 (ms) | Errors | 429s |");
console.log("| ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const s of results) {
  console.log(`| ${s.connections} | ${s.requestsPerSecond} | ${s.latencyMs.p50} | ${s.latencyMs.p95} | ${s.latencyMs.p99} | ${s.errorRate}% | ${s.rateLimited} |`);
}

await mkdir(new URL("./results/", import.meta.url), { recursive: true });
const file = new URL(`./results/${options.label}.json`, import.meta.url);
await writeFile(file, JSON.stringify({
  label: options.label,
  target: isLocal ? "local" : "remote",
  at: new Date().toISOString(),
  keyBurstLimit: keyLimit,
  firstRequestMs,
  overallRate: Number(options.rate) || null,
  durationSeconds,
  stages: results,
}, null, 2) + "\n");
console.log(`\nSaved ${fileURLToPath(file)}`);
