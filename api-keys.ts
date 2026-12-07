import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { DatabaseRow, TaskDatabase } from "./database.ts";

// ---- API keys ------------------------------------------------------------------------
// A session cookie is for a person in a browser: it is set at login, sent automatically, and
// expires in a day. An API key is for a program (a CLI, a script, a Zapier zap): the user makes
// one on purpose, pastes it into the program, and it keeps working until it expires or is revoked.
//
// The key is a long random secret: "tk_live_" + 32 random bytes. We show it ONCE, when it is
// made, and store only its SHA-256 hash. If the database leaks, the hashes cannot be used to call
// the API, and they cannot be turned back into keys.
//
// Why SHA-256 and not bcrypt (which passwords use)? bcrypt is slow on purpose, so that guessing
// a weak password like "summer2024" takes forever. A key is not guessable: 32 random bytes is
// 2^256 possibilities. So a fast hash is just as safe here, and fast matters: it runs on every
// request, and lets us find the key with an ordinary index lookup (WHERE key_hash = $1).

export const apiKeyPrefix = "tk_live_";
export const apiScopes = ["tasks:read", "tasks:write"] as const;
export type ApiScope = (typeof apiScopes)[number];

export function hashApiKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

/** The table, for both SQLite and PostgreSQL. Times are ISO strings, like the jobs table. */
export function apiKeySchema(idColumn: string) {
  return [
    `CREATE TABLE IF NOT EXISTS api_keys (
      id ${idColumn},
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_hint TEXT NOT NULL,
      scopes TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      last_used_at TEXT,
      request_count INTEGER NOT NULL DEFAULT 0,
      -- The rate limit's token bucket (rate-limit.ts): tokens left, and when. NULL means full.
      bucket_tokens DOUBLE PRECISION,
      bucket_updated_ms BIGINT
    )`,
    "CREATE INDEX IF NOT EXISTS api_keys_by_owner ON api_keys (user_id, id)",
  ];
}

export const createKeyInput = z.object({
  name: z.string().trim().min(1).max(100),
  // At least one scope, each one we know, no repeats.
  scopes: z.array(z.enum(apiScopes)).min(1).refine((scopes) => new Set(scopes).size === scopes.length, "Each scope only once."),
  expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
}).strict();

/** What the list shows. Never the key, never its hash: only the last 4 characters, to tell keys apart. */
export type ApiKeySummary = {
  id: number;
  name: string;
  key_hint: string;
  scopes: ApiScope[];
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  request_count: number;
};

const summaryColumns = "id, name, key_hint, scopes, created_at, expires_at, revoked_at, last_used_at, request_count";

function toSummary(row: DatabaseRow): ApiKeySummary {
  return {
    id: Number(row.id),
    name: String(row.name),
    key_hint: String(row.key_hint),
    scopes: String(row.scopes).split(" ") as ApiScope[],
    created_at: String(row.created_at),
    expires_at: row.expires_at === null ? null : String(row.expires_at),
    revoked_at: row.revoked_at === null ? null : String(row.revoked_at),
    last_used_at: row.last_used_at === null ? null : String(row.last_used_at),
    request_count: Number(row.request_count),
  };
}

export class KeyInputError extends Error {}

const keyFormat = /^tk_live_[A-Za-z0-9_-]{43}$/;

/** Who is calling, when a request brings a valid key. */
export type ApiCaller = { keyId: number | undefined; userId: number; scopes: readonly ApiScope[] };
export type KeyRejection = "invalid" | "revoked" | "expired";

export function createApiKeyStore(database: TaskDatabase, now = Date.now) {
  return {
    /** Makes a key. The returned `key` is the only copy that will ever exist outside the caller. */
    async create(userId: number, input: z.infer<typeof createKeyInput>) {
      const createdAt = new Date(now());
      const expiresAt = input.expires_at ? new Date(input.expires_at) : null;
      if (expiresAt && expiresAt <= createdAt) throw new KeyInputError("expires_at must be in the future.");

      const key = apiKeyPrefix + randomBytes(32).toString("base64url");
      const [row] = await database.query(
        `INSERT INTO api_keys (user_id, name, key_hash, key_hint, scopes, created_at, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${summaryColumns}`,
        [userId, input.name, hashApiKey(key), key.slice(-4), input.scopes.join(" "), createdAt.toISOString(), expiresAt?.toISOString() ?? null],
      );
      return { ...toSummary(row), key };
    },

    /** The user's keys, newest first, revoked ones included so their usage stays visible. */
    async list(userId: number) {
      const rows = await database.query(`SELECT ${summaryColumns} FROM api_keys WHERE user_id = $1 ORDER BY id DESC`, [userId]);
      return rows.map(toSummary);
    },

    /**
     * Checks a key from an Authorization header. It is hashed and looked up by the hash, exactly
     * like a session cookie. Checked on every request, so revoking or expiring takes effect at once.
     */
    async authenticate(key: string): Promise<ApiCaller | { rejected: KeyRejection }> {
      if (!keyFormat.test(key)) return { rejected: "invalid" }; // not even shaped like a key: no database trip
      const [row] = await database.query(
        "SELECT id, user_id, scopes, expires_at, revoked_at FROM api_keys WHERE key_hash = $1", [hashApiKey(key)]);
      if (!row) return { rejected: "invalid" };
      if (row.revoked_at !== null) return { rejected: "revoked" };
      if (row.expires_at !== null && Date.parse(String(row.expires_at)) <= now()) return { rejected: "expired" };
      return { keyId: Number(row.id), userId: Number(row.user_id), scopes: String(row.scopes).split(" ") as ApiScope[] };
    },

    /** Revokes one of the user's keys. Returns false if it is not theirs (or does not exist). */
    async revoke(userId: number, keyId: number) {
      const rows = await database.query(
        `UPDATE api_keys SET revoked_at = COALESCE(revoked_at, $3) WHERE id = $1 AND user_id = $2 RETURNING id`,
        [keyId, userId, new Date(now()).toISOString()],
      );
      return rows.length > 0;
    },
  };
}
