// When to try a request again, and how long to wait first.
//
//   429            wait what Retry-After says, then try again. The request was refused before it
//                  did anything, so this is safe for every method.
//   5xx            wait longer each time, with jitter.
//   network error  the same.
//   anything else  never: a wrong key or a bad title will not fix itself.
//
// The POST problem: when the answer to "add this task" is lost, the task may or may not be
// there, and asking again could add it twice. GET, PATCH and DELETE give the same end result
// however often they arrive; a POST does only if it carries an Idempotency-Key, which lets the
// server recognise the repeat. The client sends one with every POST it makes. Without one, a
// request that may have landed is never repeated.

import { ApiError, NetworkError } from "./client.ts";

/** Time and chance, passed in so that tests can wait a minute in no time. */
export interface Timing {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** From 0 up to 1, like Math.random. */
  random(): number;
}

export const realTiming: Timing = {
  now: Date.now,
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  random: Math.random,
};

export const retryPolicy = {
  maxAttempts: 4,
  /** The longest wait before the first retry; it doubles for each one after. */
  backoffMs: 1_000,
  /** No new attempt starts later than this, however long the server asks to wait. */
  maxTotalMs: 120_000,
};

export interface Retry {
  error: ApiError | NetworkError;
  waitMs: number;
  /** The attempt about to be made, counting the first request as 1. */
  attempt: number;
}

export interface RetryOptions {
  /** True when sending the same request twice ends the same as sending it once (see above). */
  repeatable: boolean;
  timing: Timing;
  onRetry?: (retry: Retry) => void;
}

/** Runs `send`, again where that is safe and useful. `send` learns if an earlier attempt may have landed. */
export async function withRetries<T>(send: (mayHaveLanded: boolean) => Promise<T>, { repeatable, timing, onRetry }: RetryOptions): Promise<T> {
  const start = timing.now();
  let mayHaveLanded = false;
  for (let attempt = 1; ; attempt++) {
    try {
      return await send(mayHaveLanded);
    } catch (error) {
      if (!(error instanceof ApiError || error instanceof NetworkError)) throw error;
      error.attempts = attempt;
      const busy = error instanceof ApiError && error.status === 429;
      const temporary = busy || error instanceof NetworkError || error.status >= 500;
      const landed = temporary && !busy && !(error instanceof NetworkError && error.neverConnected);
      mayHaveLanded ||= landed;
      error.mayHaveLanded = mayHaveLanded;
      if (!temporary || (landed && !repeatable)) throw error;
      const waitMs = waitBefore(error, attempt, timing);
      if (attempt >= retryPolicy.maxAttempts || timing.now() + waitMs - start > retryPolicy.maxTotalMs) throw error;
      onRetry?.({ error, waitMs, attempt: attempt + 1 });
      await timing.sleep(waitMs);
    }
  }
}

function waitBefore(error: ApiError | NetworkError, attempt: number, timing: Timing) {
  const asked = error instanceof ApiError ? error.retryAfterMs : undefined;
  if (error instanceof ApiError && error.status === 429 && asked !== undefined) return asked;
  // Exponential backoff gives a struggling server room. Jitter (half of the wait is random) keeps
  // all the clients that failed at the same moment from coming back at the same moment.
  const longest = retryPolicy.backoffMs * 2 ** (attempt - 1);
  const backoff = longest / 2 + (longest / 2) * timing.random();
  return Math.max(backoff, asked ?? 0); // a 503 can send Retry-After as well
}

/** Retry-After is a number of seconds, or the date to come back at. */
export function readRetryAfter(header: string | null, now: number) {
  if (header === null) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header) * 1_000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}
