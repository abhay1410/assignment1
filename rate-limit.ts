import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { TaskDatabase } from "./database.ts";

// ---- Token bucket rate limiting ----------------------------------------------------------
// Picture a bucket that holds up to 10 tokens. Every API request takes one token out. Tokens
// drip back in at 1 per second (60 a minute), but the bucket never holds more than 10.
//
//   - A script that sends one request a second never runs out.
//   - A script can send a quick burst of 10 (the bucket's size), then has to slow to 1/second.
//   - An empty bucket means 429 Too Many Requests, with Retry-After: when the next token arrives.
//
// Compared with "60 per calendar minute" (a fixed window), a bucket has no edge to abuse: with a
// fixed window you could send 60 at 12:00:59 and 60 more at 12:01:00, 120 in two seconds.
//
// We do not store a ticking counter. We store two numbers per key: how many tokens were left,
// and when that was. The refill is computed on the next request from the time that has passed.
// Because both numbers live in the api_keys row, the limit survives a restart, and every
// instance of the app shares it.

export const rateLimitPolicy = {
  /** The most requests in a burst: the bucket's size. */
  capacity: 10,
  /** Tokens added per second: 1/s is 60 requests a minute. */
  refillPerSecond: 1,
};

/** A UTC day, like 2026-12-08: the unit usage is counted in. */
export function usageDay(ms: number) {
  return new Date(ms).toISOString().slice(0, 10);
}

export type RateLimitResult = {
  allowed: boolean;
  /** Whole tokens left after this request: what X-RateLimit-Remaining shows. */
  remaining: number;
  /** Seconds until the bucket is full again. */
  resetSeconds: number;
  /** When refused: seconds until one token is back. */
  retryAfterSeconds: number;
};

/**
 * The bucket arithmetic, with no database: given what was stored and the time now, take a token
 * if there is one. `tokens` null means a key that was never used: a full bucket.
 */
export function takeToken(tokens: number | null, updatedMs: number | null, nowMs: number, policy = rateLimitPolicy) {
  const { capacity, refillPerSecond } = policy;
  const elapsedSeconds = updatedMs === null ? 0 : Math.max(0, nowMs - updatedMs) / 1000;
  const available = Math.min(capacity, (tokens ?? capacity) + elapsedSeconds * refillPerSecond);
  const allowed = available >= 1;
  const left = allowed ? available - 1 : available;
  return {
    tokens: left,
    result: {
      allowed,
      remaining: Math.floor(left),
      resetSeconds: Math.ceil((capacity - left) / refillPerSecond),
      retryAfterSeconds: allowed ? 0 : Math.ceil((1 - left) / refillPerSecond),
    } satisfies RateLimitResult,
  };
}

/**
 * A look at a bucket without taking a token: what the keys page shows as "remaining". The same
 * refill arithmetic as takeToken, so the page and the next request agree.
 */
export function peekBucket(tokens: number | null, updatedMs: number | null, nowMs: number, policy = rateLimitPolicy) {
  const { capacity, refillPerSecond } = policy;
  const elapsedSeconds = updatedMs === null ? 0 : Math.max(0, nowMs - updatedMs) / 1000;
  const available = Math.min(capacity, (tokens ?? capacity) + elapsedSeconds * refillPerSecond);
  return {
    limit: capacity,
    remaining: Math.floor(available),
    reset_seconds: Math.ceil((capacity - available) / refillPerSecond),
  };
}

/**
 * One API request by a key: refills and takes a token, and meters the call (last_used_at and
 * request_count), all in one transaction. On PostgreSQL the row is locked (FOR UPDATE), so two
 * requests at the same moment cannot both take the last token. SQLite runs one write
 * transaction at a time anyway.
 */
export async function chargeApiKey(database: TaskDatabase, keyId: number, nowMs: number, policy = rateLimitPolicy) {
  const lock = database.dialect === "postgres" ? "FOR UPDATE" : "";
  return database.withTransaction(async (tx) => {
    const [row] = await tx.query(`SELECT bucket_tokens, bucket_updated_ms FROM api_keys WHERE id = $1 ${lock}`, [keyId]);
    const stored = row?.bucket_tokens;
    const { tokens, result } = takeToken(
      stored === null || stored === undefined ? null : Number(stored),
      row?.bucket_updated_ms === null || row?.bucket_updated_ms === undefined ? null : Number(row.bucket_updated_ms),
      nowMs,
      policy,
    );
    // Every call is metered, refused ones too: they are calls, and seeing them helps a developer
    // notice a script that is hammering the API.
    await tx.query(
      `UPDATE api_keys SET bucket_tokens = $2, bucket_updated_ms = $3, last_used_at = $4, request_count = request_count + 1
        WHERE id = $1`,
      [keyId, tokens, nowMs, new Date(nowMs).toISOString()],
    );
    // And today's row for GET /api/v1/usage: made by the first call of the day, then counted up.
    await tx.query(
      `INSERT INTO api_key_usage (key_id, day, request_count) VALUES ($1, $2, 1)
        ON CONFLICT (key_id, day) DO UPDATE SET request_count = api_key_usage.request_count + 1`,
      [keyId, usageDay(nowMs)],
    );
    return result;
  });
}

// ---- The second limit: per IP address -------------------------------------------------------
// The key limit has a gap: keys are free. Someone who wants more than 60 a minute can mint ten
// keys and get 600. And a flood of requests with made-up keys never reaches a key's bucket at
// all, yet each one costs a database lookup. So every /api/v1 request also takes a token from
// a bucket for the address it came from, checked BEFORE the key is even looked up.
//
// It is looser than the key limit (120 a minute, bursts of 20), so one person running two
// scripts on one machine never notices it. It is a backstop, not the main limit: many people
// can share one address (an office, a university, a phone network), so it cannot be strict.

export const addressRateLimitPolicy = {
  capacity: 20,
  refillPerSecond: 2,
};

export type RateLimitPolicy = { capacity: number; refillPerSecond: number };

/**
 * A policy from the environment, for load testing on your own machine: for example
 * API_KEY_RATE_LIMIT="100000,100000" (burst, per second). Raising the numbers keeps every
 * request paying for the limiter's transaction, so a load test still measures its cost.
 * Never set these on Render: the defaults are the published limits.
 */
export function rateLimitPolicyFromEnv(value: string | undefined, fallback: RateLimitPolicy): RateLimitPolicy {
  if (!value?.trim()) return fallback;
  const [capacity, refillPerSecond] = value.split(",").map((part) => Number(part.trim()));
  if (!(capacity >= 1 && refillPerSecond > 0)) throw new Error(`A rate limit must look like "burst,perSecond", not "${value}".`);
  return { capacity, refillPerSecond };
}

/**
 * The caller's address. Behind a proxy (Render's load balancer) the socket's address is the
 * proxy's, and the real one is in X-Forwarded-For. Anyone can send that header, so we only
 * trust the entries our own proxies appended: the last `trustedHops` of them. With 0 (the
 * default, for running locally) the header is ignored.
 */
export function clientAddress(request: IncomingMessage, trustedHops: number) {
  const socketAddress = request.socket.remoteAddress ?? "unknown";
  if (trustedHops <= 0) return socketAddress;
  const header = request.headers["x-forwarded-for"];
  const chain = (Array.isArray(header) ? header.join(",") : header ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  return chain[chain.length - trustedHops] ?? socketAddress;
}

/** The address is stored hashed: the table only needs to tell callers apart, not know who they are. */
function addressBucketName(address: string) {
  return "ip:" + createHash("sha256").update(address).digest("hex");
}

export async function chargeAddress(database: TaskDatabase, address: string, nowMs: number, policy = addressRateLimitPolicy) {
  const name = addressBucketName(address);
  const lock = database.dialect === "postgres" ? "FOR UPDATE" : "";
  return database.withTransaction(async (tx) => {
    // Make sure the row exists first (a full bucket), so that on PostgreSQL there is always a
    // row to lock, even for the very first two requests from an address arriving together.
    await tx.query(
      "INSERT INTO rate_limit_buckets (name, tokens, updated_ms) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING",
      [name, policy.capacity, nowMs]);
    const [row] = await tx.query(`SELECT tokens, updated_ms FROM rate_limit_buckets WHERE name = $1 ${lock}`, [name]);
    const { tokens, result } = takeToken(Number(row.tokens), Number(row.updated_ms), nowMs, policy);
    await tx.query("UPDATE rate_limit_buckets SET tokens = $2, updated_ms = $3 WHERE name = $1", [name, tokens, nowMs]);
    return result;
  });
}

/**
 * Housekeeping, run by the worker: a bucket untouched long enough to be full again is the same
 * as no row at all, so it is deleted. (The address table stays small: only recent callers.)
 * Daily usage older than 30 days is dropped too; /api/v1/usage only shows a week.
 */
export async function purgeRateLimitRows(database: TaskDatabase, nowMs: number, policy = addressRateLimitPolicy) {
  const fullAfterMs = (policy.capacity / policy.refillPerSecond) * 1000;
  const buckets = await database.query("DELETE FROM rate_limit_buckets WHERE updated_ms <= $1 RETURNING name", [nowMs - fullAfterMs]);
  const usage = await database.query("DELETE FROM api_key_usage WHERE day < $1 RETURNING key_id", [usageDay(nowMs - 30 * 86_400_000)]);
  return { buckets: buckets.length, usageDays: usage.length };
}

/** The worker loop around purgeRateLimitRows: every 10 minutes until shut down. */
export async function runRateLimitJanitor(database: TaskDatabase, signal: AbortSignal, everyMs = 10 * 60_000) {
  while (!signal.aborted) {
    try {
      await purgeRateLimitRows(database, Date.now());
    } catch (error) {
      console.error("Could not purge old rate limit rows:", error instanceof Error ? error.message : error);
    }
    await sleep(everyMs, undefined, { signal }).catch(() => {});
  }
}
