// Share links: one task, read-only, for anyone who has the link.
//
// The link is a capability URL: the random token in it is the whole credential, so whoever holds
// the link can view the task, and nobody else can. Like an API key it is 32 random bytes, shown
// once when it is made, and stored only as a SHA-256 hash: someone who reads the database (a
// backup, a leaked dump, a curious admin) gets hashes, which open nothing.
//
// A link stops working when it expires (7 days unless asked otherwise) or when its owner revokes
// it, and at once when its task is deleted. One task has at most one live link: sharing again
// revokes the old one, because the old URL can never be shown again.

import { createHash, randomBytes } from "node:crypto";
import type { TaskDatabase } from "./database.ts";

export function shareSchema(idColumn: string) {
  return [
    `CREATE TABLE IF NOT EXISTS task_shares (
      id ${idColumn},
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      -- How often the page was opened, so the owner can tell whether anyone has.
      view_count INTEGER NOT NULL DEFAULT 0,
      last_viewed_at TEXT
    )`,
    "CREATE INDEX IF NOT EXISTS task_shares_by_task ON task_shares (task_id)",
    "CREATE INDEX IF NOT EXISTS task_shares_by_owner ON task_shares (user_id)",
  ];
}

export const defaultShareSeconds = 7 * 24 * 60 * 60;
export const maxShareSeconds = 30 * 24 * 60 * 60;
export const minShareSeconds = 60;

/** 32 random bytes in base64url are always 43 characters from this set. */
export const isShareToken = (token: string) => /^[A-Za-z0-9_-]{43}$/.test(token);

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** What the owner sees about a live link. Never the token: it cannot be recovered. */
export interface ShareStatus {
  task_id: number;
  created_at: string;
  expires_at: string;
  views: number;
  last_viewed_at: string | null;
}

const statusColumns = "task_id, created_at, expires_at, view_count, last_viewed_at";
const live = "revoked_at IS NULL AND expires_at > $2";

function toStatus(row: Record<string, unknown>): ShareStatus {
  return {
    task_id: Number(row.task_id),
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    views: Number(row.view_count),
    last_viewed_at: row.last_viewed_at === null ? null : String(row.last_viewed_at),
  };
}

export function createShareLinks(database: TaskDatabase, now: () => number) {
  const isoNow = () => new Date(now()).toISOString();

  return {
    /**
     * Makes a new link for a task the user owns, revoking any live one. Returns the token, which
     * exists only in this answer, or undefined when the task is not theirs (or does not exist).
     */
    async create(userId: number, taskId: number, seconds: number) {
      const token = randomBytes(32).toString("base64url");
      const nowIso = isoNow();
      const expiresAt = new Date(now() + seconds * 1000).toISOString();
      const row = await database.withTransaction(async (tx) => {
        const [task] = await tx.query("SELECT id FROM tasks WHERE id = $1 AND user_id = $2", [taskId, userId]);
        if (!task) return;
        await tx.query(`UPDATE task_shares SET revoked_at = $2 WHERE task_id = $1 AND ${live}`, [taskId, nowIso]);
        const [created] = await tx.query(
          `INSERT INTO task_shares (task_id, user_id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)
           RETURNING ${statusColumns}`, [taskId, userId, hashToken(token), nowIso, expiresAt]);
        return created;
      });
      return row && { token, ...toStatus(row) };
    },

    /** The task's live link, if any. undefined when the task is not theirs. */
    async status(userId: number, taskId: number) {
      const [task] = await database.query("SELECT id FROM tasks WHERE id = $1 AND user_id = $2", [taskId, userId]);
      if (!task) return;
      const [row] = await database.query(
        `SELECT ${statusColumns} FROM task_shares WHERE task_id = $1 AND ${live} ORDER BY id DESC`, [taskId, isoNow()]);
      return { share: row ? toStatus(row) : null };
    },

    /** Every live link of the user, for the task list to mark shared tasks. */
    async list(userId: number) {
      const rows = await database.query(
        `SELECT ${statusColumns} FROM task_shares WHERE user_id = $1 AND ${live} ORDER BY task_id`, [userId, isoNow()]);
      return rows.map(toStatus);
    },

    /** Kills the task's link from the next request on. false when the task is not theirs. */
    async revoke(userId: number, taskId: number) {
      const [task] = await database.query("SELECT id FROM tasks WHERE id = $1 AND user_id = $2", [taskId, userId]);
      if (!task) return false;
      await database.query(`UPDATE task_shares SET revoked_at = $2 WHERE task_id = $1 AND ${live}`, [taskId, isoNow()]);
      return true;
    },

    /** The live share for a token, without counting a view: for the rate limit, before the page. */
    async find(token: string) {
      const [row] = await database.query(`SELECT id FROM task_shares WHERE token_hash = $1 AND ${live}`, [hashToken(token), isoNow()]);
      return row ? Number(row.id) : undefined;
    },

    /**
     * Opens a share: counts the view and returns what the page shows, and only that. The token
     * is checked again here, so a link revoked a moment ago still fails.
     */
    async open(shareId: number) {
      const nowIso = isoNow();
      const [share] = await database.query(
        `UPDATE task_shares SET view_count = view_count + 1, last_viewed_at = $2 WHERE id = $1 AND ${live}
         RETURNING task_id, user_id, expires_at`, [shareId, nowIso]);
      if (!share) return;
      // The owner check is belt and braces: tasks never change hands.
      const [task] = await database.query(
        "SELECT title, description, status, created_at FROM tasks WHERE id = $1 AND user_id = $2", [share.task_id, share.user_id]);
      if (!task) return;
      return {
        title: String(task.title),
        description: task.description === null ? null : String(task.description),
        status: String(task.status),
        created_at: new Date(task.created_at as string | Date).toISOString(), // text in SQLite, a Date from PostgreSQL
        expires_at: String(share.expires_at),
      };
    },
  };
}

export type SharedTask = NonNullable<Awaited<ReturnType<ReturnType<typeof createShareLinks>["open"]>>>;

/**
 * Headers for every answer under /shared/, the 404 and 429 included. no-store: no browser,
 * proxy or CDN keeps a copy. noindex: a search engine that finds a leaked link does not list it.
 * no-referrer: the page has no links, but if one is ever added, it must not carry the token on.
 */
export const sharedPageHeaders = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  // No scripts, no images, no requests at all: only the inline style below.
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const statusLabels: Record<string, string> = { todo: "To do", in_progress: "In progress", done: "Done" };

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** A page that stands alone: no app code, no links, nothing to click. */
export function renderSharedTask(task: SharedTask) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>Shared task</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; color: #1f2933; background: #f5f7fa; margin: 0; padding: 2rem 1rem; }
  main { max-width: 36rem; margin: 0 auto; background: #fff; border: 1px solid #d9e2ec; border-radius: 8px; padding: 1.5rem; }
  .status { display: inline-block; font-size: .85rem; font-weight: 600; padding: .1rem .6rem; border-radius: 999px; background: #e4e7eb; }
  .done { background: #d1fae5; } .in_progress { background: #fef3c7; }
  h1 { font-size: 1.4rem; margin: .6rem 0; overflow-wrap: anywhere; }
  .description { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0 0 1rem; }
  footer { color: #52606d; font-size: .85rem; border-top: 1px solid #e4e7eb; padding-top: .8rem; }
</style>
</head>
<body>
<main>
  <span class="status ${escapeHtml(task.status)}">${escapeHtml(statusLabels[task.status] ?? task.status)}</span>
  <h1>${escapeHtml(task.title)}</h1>
  ${task.description ? `<p class="description">${escapeHtml(task.description)}</p>` : ""}
  <footer>Created ${day(task.created_at)}. A read-only copy, shared with a link that expires ${day(task.expires_at)}.</footer>
</main>
</body>
</html>
`;
}
