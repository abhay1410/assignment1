import type { IncomingMessage } from "node:http";
import { z } from "zod";
import type { DatabaseRow } from "./database.ts";

// ---- Export and import: one JSON format, versioned --------------------------------------
// The file says which version of the format it is. Today there is only version 1. When the
// format changes, it becomes version 2, and the importer can still read old files, because
// it knows which rules to apply to which version: a file never has to be guessed at.

export const exportFormatVersion = 1;
/** The most an import may upload. Counted as the bytes arrive: Content-Length is only a claim. */
export const maxImportBytes = 1024 * 1024;
/** The most tasks one import may hold, and so the most one export file holds. */
export const maxImportTasks = 1000;
/** How far in the future a created_at may be, for clocks that are a little off. */
const allowedClockSkewMs = 5 * 60_000;

const statuses = ["todo", "in_progress", "done"] as const;
const isoDateTime = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString());
const noNullCharacter = (text: string) => !text.includes("\0");

/** One task in the file. Strict: a field this version does not know is an error, not ignored. */
const fileTask = z.strictObject({
  // The id the task had in the account it came from. Read, so the file is valid, and never used:
  // ids belong to the database they were made in, and here they could point at anyone's task.
  id: z.number().int().positive().optional(),
  title: z.string().trim().min(1, "must be non-empty text").refine(noNullCharacter, "cannot contain a null character"),
  description: z.string().refine(noNullCharacter, "cannot contain a null character").nullable(),
  status: z.enum(statuses),
  created_at: isoDateTime,
  remind_at: isoDateTime.nullable(),
  source: z.literal("smart_add").optional(),
});

const fileHeader = z.strictObject({
  version: z.number(),
  exported_at: isoDateTime,
  next_after_id: z.number().int().positive().nullable().optional(),
  tasks: z.array(z.unknown()),
});

export type ImportTask = {
  title: string;
  description: string | null;
  status: (typeof statuses)[number];
  created_at: string;
  remind_at: string | null;
  ai_generated: 0 | 1;
};

export type ImportProblem = { status: number; body: { error: string; code: string; index?: number; field?: string; errors?: FieldError[] } };
type FieldError = { index: number; field: string; message: string };

/**
 * Checks a whole file and turns it into tasks ready to insert, or says what is wrong with it.
 * All or nothing: one bad task rejects the file, and the answer names every bad task (up to 20),
 * by its index in `tasks` and the field.
 */
export function readImportFile(body: unknown, nowMs: number):
  { tasks: ImportTask[]; remindersDropped: number } | { problem: ImportProblem } {
  const header = fileHeader.safeParse(body);
  if (!header.success) {
    const issue = header.error.issues[0];
    const field = issue.path.join(".") || (issue.code === "unrecognized_keys" ? issue.keys.join(", ") : "");
    return { problem: { status: 422, body: { error: `The file is not a task export: ${field ? `${field}: ` : ""}${issue.message}`, code: "invalid_file", field } } };
  }
  if (header.data.version !== exportFormatVersion) {
    return { problem: { status: 422, body: { error: `This file is format version ${header.data.version}; this server reads version ${exportFormatVersion}.`, code: "unsupported_version", field: "version" } } };
  }
  const items = header.data.tasks;
  if (items.length > maxImportTasks) {
    return { problem: { status: 413, body: { error: `The file has ${items.length} tasks; one import takes at most ${maxImportTasks}.`, code: "too_many_tasks" } } };
  }

  const tasks: ImportTask[] = [];
  const errors: FieldError[] = [];
  let remindersDropped = 0;
  items.forEach((item, index) => {
    const parsed = fileTask.safeParse(item);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = issue.path.join(".") || (issue.code === "unrecognized_keys" ? issue.keys.join(", ") : "(task)");
        errors.push({ index, field, message: issue.message });
      }
      return;
    }
    const task = parsed.data;
    if (Date.parse(task.created_at) > nowMs + allowedClockSkewMs) {
      errors.push({ index, field: "created_at", message: "is in the future" });
      return;
    }
    // A reminder for a moment that has passed would fire the second the import commits, all of
    // them at once. The task is kept; its stale reminder is not. The answer says how many.
    let remindAt = task.remind_at;
    if (remindAt !== null && Date.parse(remindAt) <= nowMs) {
      remindAt = null;
      remindersDropped += 1;
    }
    tasks.push({
      title: task.title, description: task.description, status: task.status, created_at: task.created_at,
      remind_at: remindAt, ai_generated: task.source === "smart_add" ? 1 : 0,
    });
  });

  if (errors.length > 0) {
    const [first] = errors;
    return {
      problem: {
        status: 422,
        body: {
          error: `tasks[${first.index}].${first.field}: ${first.message}.${errors.length > 1 ? ` ${errors.length - 1} more problem${errors.length > 2 ? "s" : ""} in the file.` : ""} Nothing was imported.`,
          code: "invalid_task", index: first.index, field: first.field, errors: errors.slice(0, 20),
        },
      },
    };
  }
  return { tasks, remindersDropped };
}

// ---- Dedupe -----------------------------------------------------------------------------
// Identity is the content plus when the task was created: title, description and created_at.
// Not the id (it means nothing in another account), and not the status or reminder (those
// change; it is still the same task). Counted, not just matched: a file with "Buy milk" twice
// (same instant) next to an account with one imports one more, so two genuinely identical
// tasks are both kept, and importing the same file again adds nothing.

function identity(task: { title: unknown; description: unknown; created_at: unknown }) {
  return JSON.stringify([String(task.title), task.description ?? null, new Date(task.created_at as string | Date).toISOString()]);
}

/** Splits the file's tasks into the ones the account does not have yet, and a count of the rest. */
export function planImport(existing: DatabaseRow[], tasks: ImportTask[]) {
  const have = new Map<string, number>();
  for (const row of existing) {
    const key = identity(row);
    have.set(key, (have.get(key) ?? 0) + 1);
  }
  const toInsert: ImportTask[] = [];
  for (const task of tasks) {
    const key = identity(task);
    const left = have.get(key) ?? 0;
    if (left > 0) have.set(key, left - 1);
    else toInsert.push(task);
  }
  return { toInsert, existing: tasks.length - toInsert.length };
}

// ---- Export -----------------------------------------------------------------------------

/**
 * Writes the export file for rows already in id order. A file holds at most `maxImportTasks`
 * tasks and at most `maxImportBytes`, so every export can be imported again as it is. Past
 * either cap the file stops, and `next_after_id` says where the next file starts
 * (GET /tasks/export?after_id=N). On a complete export it is null.
 */
export function writeExportFile(rows: DatabaseRow[], exportedAt: string) {
  const header = (next: number | null) =>
    `{\n  "version": ${exportFormatVersion},\n  "exported_at": ${JSON.stringify(exportedAt)},\n  "next_after_id": ${next ?? "null"},\n  "tasks": [`;
  // The longest the header and footer can be, with the largest id the cap allows.
  const frame = Buffer.byteLength(header(Number.MAX_SAFE_INTEGER) + "\n  ]\n}\n");
  const lines: string[] = [];
  let bytes = frame;
  let next: number | null = null;
  for (const [index, row] of rows.entries()) {
    const task = {
      id: Number(row.id),
      title: String(row.title),
      description: row.description === null || row.description === undefined ? null : String(row.description),
      status: String(row.status),
      created_at: new Date(row.created_at as string | Date).toISOString(),
      remind_at: typeof row.remind_at === "string" ? row.remind_at : null,
      ...(Number(row.ai_generated) === 1 ? { source: "smart_add" } : {}),
    };
    const line = `\n    ${JSON.stringify(task)}`;
    const size = Buffer.byteLength(line) + 1; // and its comma
    if (lines.length === maxImportTasks || bytes + size > maxImportBytes) {
      next = Number(rows[index - 1].id);
      break;
    }
    lines.push(line);
    bytes += size;
  }
  const text = `${header(next)}${lines.join(",")}${lines.length ? "\n  " : ""}]\n}\n`;
  return { text, count: lines.length, nextAfterId: next };
}

// ---- Reading an upload, counting bytes as they arrive ----------------------------------

/**
 * Reads a JSON body of at most `limit` bytes. Content-Length is checked first, as a cheap early
 * no, but it is not trusted: a chunked upload has none, so every chunk is counted as it arrives,
 * and reading stops the moment the upload passes the limit, keeping none of it. On a problem it
 * returns the answer to send; `hangUp` means the client may still be sending, so close the
 * connection after answering instead of reading the rest.
 */
export async function readJsonUpTo(request: IncomingMessage, limit: number):
  Promise<{ json: unknown } | { status: number; error: string; code: string; hangUp?: boolean }> {
  const contentType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    return { status: 415, error: "Send the file as application/json", code: "unsupported_media_type" };
  }
  const tooLarge = { status: 413, error: `The file is larger than ${limit / 1024 / 1024} MB. Export fewer tasks per file.`, code: "file_too_large", hangUp: true };
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) return tooLarge;

  const body = await new Promise<Buffer | undefined>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    const onData = (chunk: Buffer) => {
      received += chunk.length;
      if (received <= limit) {
        chunks.push(chunk);
        return;
      }
      request.off("data", onData);
      request.off("end", onEnd);
      request.pause();
      chunks.length = 0;
      resolve(undefined);
    };
    const onEnd = () => resolve(Buffer.concat(chunks));
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", reject);
  });
  if (!body) return tooLarge;

  try {
    return { json: JSON.parse(body.toString("utf8")) };
  } catch {
    return { status: 400, error: "The file is not valid JSON.", code: "invalid_json" };
  }
}
