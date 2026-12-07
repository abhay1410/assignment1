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
    return result;
  });
}
