import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { TaskDatabase } from "./database.ts";
import { logger } from "./log.ts";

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
  return { tokens: left, result: rateLimitResult(left, allowed, policy) };
}

/** What a caller is told, from the tokens left in the bucket after the request. */
function rateLimitResult(left: number, allowed: boolean, policy: RateLimitPolicy): RateLimitResult {
  return {
    allowed,
    remaining: Math.floor(left),
    resetSeconds: Math.ceil((policy.capacity - left) / policy.refillPerSecond),
    retryAfterSeconds: allowed ? 0 : Math.ceil((1 - left) / policy.refillPerSecond),
  };
}

// ---- Taking a token in one statement ---------------------------------------------------------
// The first version read the bucket (SELECT ... FOR UPDATE), did the arithmetic in Node, and wrote
// it back, all in one transaction. That holds the row's lock across several round trips between
// Node and the database, and every request from one key queues for that row: the load test found
// it was where nearly all the database's time went ("Load testing" in the README).
//
// Now the database does the same arithmetic inside a single UPDATE: "refill, and take a token
// WHERE at least one is available". PostgreSQL still locks the row, so two requests cannot both
// take the last token (a request that had to wait re-checks the WHERE on the newest version of the
// row), but only for the length of one statement. The SQL below is takeToken's formula.

/** Tokens in the bucket now, refilled for the time since it was last touched: $2 now, $3 capacity, $4 per second. */
function availableNow(tokens: string, updatedMs: string) {
  const now = "CAST($2 AS BIGINT)";
  const capacity = "CAST($3 AS DOUBLE PRECISION)";
  const refilled = `COALESCE(${tokens}, ${capacity}) + (CASE WHEN ${updatedMs} IS NULL OR ${now} <= ${updatedMs} THEN 0 ` +
    `ELSE (${now} - ${updatedMs}) / 1000.0 END) * CAST($4 AS DOUBLE PRECISION)`;
  return `(CASE WHEN ${refilled} > ${capacity} THEN ${capacity} ELSE ${refilled} END)`;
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
 * One API request by a key: refills and takes a token in one UPDATE, and meters the call
 * (last_used_at, request_count, today's usage row). Refused calls are metered too.
 */
export async function chargeApiKey(database: TaskDatabase, keyId: number, nowMs: number, policy = rateLimitPolicy) {
  const values = [keyId, nowMs, policy.capacity, policy.refillPerSecond, new Date(nowMs).toISOString()];
  const available = availableNow("bucket_tokens", "bucket_updated_ms");
  // In an UPDATE, every expression sees the row as it was before it, so `available` uses the old time.
  const meter = "bucket_updated_ms = $2, last_used_at = $5, request_count = request_count + 1";
  let [row] = await database.query(
    `UPDATE api_keys SET bucket_tokens = ${available} - 1, ${meter} WHERE id = $1 AND ${available} >= 1 RETURNING bucket_tokens`,
    values);
  const allowed = row !== undefined;
  if (!allowed) {
    // Empty bucket: record the refill and the refused call, and tell the caller when to come back.
    [row] = await database.query(`UPDATE api_keys SET bucket_tokens = ${available}, ${meter} WHERE id = $1 RETURNING bucket_tokens`, values);
  }
  // Every call is metered, refused ones too: they are calls, and seeing them helps a developer
  // notice a script that is hammering the API. Today's row for GET /api/v1/usage is made by the
  // first call of the day, then counted up.
  await database.query(
    `INSERT INTO api_key_usage (key_id, day, request_count) VALUES ($1, $2, 1)
      ON CONFLICT (key_id, day) DO UPDATE SET request_count = api_key_usage.request_count + 1`,
    [keyId, usageDay(nowMs)],
  );
  return rateLimitResult(Number(row?.bucket_tokens ?? 0), allowed, policy);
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

export function chargeAddress(database: TaskDatabase, address: string, nowMs: number, policy = addressRateLimitPolicy) {
  return chargeBucket(database, addressBucketName(address), nowMs, policy);
}

// ---- Share links: the one route strangers can reach ------------------------------------------
// GET /shared/{token} needs no account, so two buckets guard it. Per address, checked first, so
// guessing tokens costs a token from the guesser's own bucket (and guessing 2^256 tokens is
// hopeless anyway). Per link, so a link posted somewhere busy cannot be used to hammer the server
// from many addresses. Both refill within 10 s, like the address bucket, which is what the
// janitor below assumes when it deletes buckets untouched for that long.
export const shareAddressRateLimitPolicy: RateLimitPolicy = { capacity: 10, refillPerSecond: 1 };
export const shareLinkRateLimitPolicy: RateLimitPolicy = { capacity: 20, refillPerSecond: 2 };

export function chargeShareAddress(database: TaskDatabase, address: string, nowMs: number, policy = shareAddressRateLimitPolicy) {
  return chargeBucket(database, "share-" + addressBucketName(address), nowMs, policy);
}

export function chargeShareLink(database: TaskDatabase, shareId: number, nowMs: number, policy = shareLinkRateLimitPolicy) {
  return chargeBucket(database, `share:${shareId}`, nowMs, policy);
}

/** Takes a token from the named bucket in rate_limit_buckets, making the bucket on first use. */
async function chargeBucket(database: TaskDatabase, name: string, nowMs: number, policy: RateLimitPolicy) {
  const values = [name, nowMs, policy.capacity, policy.refillPerSecond];
  const available = availableNow("rate_limit_buckets.tokens", "rate_limit_buckets.updated_ms");
  // One statement: a first request from an address makes its bucket (full, minus this request);
  // later ones refill and take a token, only WHERE one is available.
  let [row] = await database.query(
    `INSERT INTO rate_limit_buckets (name, tokens, updated_ms) VALUES ($1, CAST($3 AS DOUBLE PRECISION) - 1, $2)
      ON CONFLICT (name) DO UPDATE SET tokens = ${available} - 1, updated_ms = $2
      WHERE ${available} >= 1
      RETURNING tokens`, values);
  const allowed = row !== undefined;
  if (!allowed) {
    [row] = await database.query(
      `UPDATE rate_limit_buckets SET tokens = ${available}, updated_ms = $2 WHERE name = $1 RETURNING tokens`, values);
  }
  return rateLimitResult(Number(row?.tokens ?? 0), allowed, policy);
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
      logger.error("Could not purge old rate limit rows", { error });
    }
    await sleep(everyMs, undefined, { signal }).catch(() => {});
  }
}
