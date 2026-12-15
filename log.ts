// Structured logs: one JSON object per line on stdout, so a log search can filter on fields
// (`status`, `request_id`, `user_id`) instead of guessing at the wording of a sentence.
//
//   {"level":"info","time":"2026-12-15T12:00:00.000Z","message":"request","request_id":"…",
//    "method":"GET","route":"/api/v1/tasks","status":200,"duration_ms":4.2,"user_id":2,"key_id":7}
//
// Every line written while a request is being handled carries that request's id (and the user or
// key, once known) without being passed around: AsyncLocalStorage follows the request through
// every await. And the logger itself removes secrets, so a careless call cannot leak them.

import { AsyncLocalStorage } from "node:async_hooks";

export type LogFields = Record<string, unknown>;
export type LogLevel = "debug" | "info" | "warn" | "error";
export type Logger = {
  [level in LogLevel]: (message: string, fields?: unknown) => void;
} & {
  /**
   * A logger that adds `fields` to every line. It shares this logger's error sinks, unless
   * `ownSinks`: then sinks added to the child are its own (one app's error table, in tests that
   * run several apps in one process), while the parent's sinks still get its errors too.
   */
  child(fields: LogFields, options?: { ownSinks?: boolean }): Logger;
  /**
   * Also hand every `error` line that has an `error` field (already redacted) to `sink`, whatever
   * the level setting: the error table (error-log.ts) uses this. Returns a function that detaches it.
   */
  addErrorSink(sink: ErrorSink): () => void;
};
export type ErrorSink = (line: LogFields) => void;

/** What is known about the request being handled, filled in as the app finds it out. */
export type RequestContext = { requestId: string; userId?: number; keyId?: number };
export const requestContext = new AsyncLocalStorage<RequestContext>();

const levels: Record<LogLevel | "silent", number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

// ---- Never log a secret -----------------------------------------------------------------------
// By field name: anything that sounds like a credential is replaced, whatever its value.
const secretField = /pass(word)?|secret|token|cookie|authori[sz]ation|api[_-]?key|^key$|session|^body$/i;
// By shape, inside any text: an API key or a bearer credential that ended up in a message.
const secretText: [RegExp, string][] = [
  [/tk_live_[A-Za-z0-9_-]+/g, "tk_live_[redacted]"],
  [/(Bearer\s+)[^\s"']+/gi, "$1[redacted]"],
  [/(session=)[^;\s"']+/gi, "$1[redacted]"],
];

function scrubText(text: string) {
  return secretText.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

/** A copy of `value` that is safe to write: no credentials, errors as {name, message, stack}. */
export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrubText(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubText(value.message),
      ...(value.stack ? { stack: scrubText(value.stack) } : {}),
      ...(value.cause !== undefined && depth < 4 ? { cause: redact(value.cause, depth + 1) } : {}),
    };
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= 5) return "[too deep]";
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, secretField.test(key) ? "[redacted]" : redact(item, depth + 1)]));
}

// ---- The logger --------------------------------------------------------------------------------

function defaultLevel(): LogLevel | "silent" {
  const configured = process.env.LOG_LEVEL;
  if (configured && configured in levels) return configured as LogLevel | "silent";
  // Under `node --test` the app's request logs would bury the test report; tests that check
  // logging pass their own `write` and level.
  return process.env.NODE_TEST_CONTEXT ? "silent" : "info";
}

export function createLogger(
  base: LogFields = {},
  { write = (line: string) => process.stdout.write(line + "\n"), level = defaultLevel(), sinks = new Set<ErrorSink>() }:
    { write?: (line: string) => void; level?: LogLevel | "silent"; sinks?: Set<ErrorSink> } = {},
): Logger {
  function log(lineLevel: LogLevel, message: string, fields?: unknown) {
    const captured = lineLevel === "error" && sinks.size > 0;
    if (levels[lineLevel] < levels[level] && !captured) return;
    const context = requestContext.getStore();
    // `log.error("text", error)` works like console.error: a non-object second argument is kept too.
    const extra = fields instanceof Error ? { error: fields }
      : fields !== null && typeof fields === "object" && !Array.isArray(fields) ? fields as LogFields
      : fields === undefined ? {} : { detail: fields };
    const line = {
      level: lineLevel,
      time: new Date().toISOString(),
      message,
      ...base,
      ...(context ? { request_id: context.requestId } : {}),
      ...(context?.userId !== undefined ? { user_id: context.userId } : {}),
      ...(context?.keyId !== undefined ? { key_id: context.keyId } : {}),
      ...extra,
    };
    let text: string;
    try {
      text = JSON.stringify(redact(line), (_key, value) => typeof value === "bigint" ? value.toString() : value);
    } catch {
      text = JSON.stringify({ level: lineLevel, time: line.time, message: scrubText(message), log_error: "fields could not be serialised" });
    }
    if (levels[lineLevel] >= levels[level]) write(text);
    if (captured && "error" in extra) {
      const safe = JSON.parse(text) as LogFields;
      for (const sink of sinks) {
        try {
          sink(safe);
        } catch {
          // A sink must never break logging, or the request that is logging.
        }
      }
    }
  }
  return {
    debug: (message, fields) => log("debug", message, fields),
    info: (message, fields) => log("info", message, fields),
    warn: (message, fields) => log("warn", message, fields),
    error: (message, fields) => log("error", message, fields),
    child: (fields, { ownSinks = false } = {}) =>
      createLogger({ ...base, ...fields }, { write, level, sinks: ownSinks ? new Set(sinks) : sinks }),
    addErrorSink(sink) {
      sinks.add(sink);
      return () => sinks.delete(sink);
    },
  };
}

/** The process's logger. Each line says which process wrote it: "server", "worker" or "render-service". */
export const logger = createLogger({ process: (process.argv[1] ?? "node").replace(/^.*[\\/]/, "").replace(/\.[jt]s$/, "") });

// ---- Request ids -------------------------------------------------------------------------------

// A caller's own id is reused only if it is short and plain, so it is safe to echo in a header
// and to log; anything else gets a fresh one.
const callerRequestId = /^[A-Za-z0-9._:-]{1,128}$/;

export function requestIdFrom(header: string | string[] | undefined, mint: () => string) {
  const value = Array.isArray(header) ? header[0] : header;
  return value !== undefined && callerRequestId.test(value) ? value : mint();
}
