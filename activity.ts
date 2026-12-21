import { MongoServerError, ObjectId, type Collection, type Db, type Filter } from "mongodb";

// ---- The document shape ------------------------------------------------------
// One document per task write. The task is EMBEDDED as a snapshot (a copy of how it
// looked at that moment), so the feed still reads "Created 'Call the plumber'" after the
// task is renamed or deleted. The user and the task are REFERENCED by id only: the feed
// never needs anything else about the user, and the live task lives in PostgreSQL/SQLite.

export type TaskSnapshot = {
  title: string;
  description: string | null;
  status: string;
  remind_at?: string;
};

type BaseEvent = { userId: number; at: Date };

/** The shape varies by action: that is the "schema-less" part, made explicit in TypeScript. */
export type ActivityInput =
  | { action: "created" | "deleted"; userId: number; taskId: number; task: TaskSnapshot }
  | { action: "updated"; userId: number; taskId: number; task: TaskSnapshot; changes: string[] }
  | { action: "smart_add"; userId: number; taskIds: number[]; tasks: TaskSnapshot[] }
  // One event per import, with counts only: an import can hold 1,000 tasks, too many to copy here.
  | { action: "imported"; userId: number; count: number; existing: number };

export type ActivityDocument = ActivityInput & BaseEvent & { _id: ObjectId };

/** What the API sends to the browser: plain JSON, with the id as a string. */
export type ActivityEvent = Omit<ActivityDocument, "_id" | "at" | "userId"> & { id: string; at: string };

export type ActivityPage = { events: ActivityEvent[]; next_before: string | null };

/**
 * How a copied outbox row is recorded. `at` is when the task write happened (the row's
 * created_at), and `outboxId` makes the copy idempotent: recording the same row again does nothing.
 */
export type RecordOptions = { at?: Date; outboxId?: number };

/** Anything that can save and list activity. The app depends on this shape, so tests can use a fake. */
export interface ActivityStore {
  /** Returns true if the event was stored now, false if this outbox row was already there. */
  record(input: ActivityInput, options?: RecordOptions): Promise<boolean>;
  list(userId: number, options?: { before?: string; limit?: number }): Promise<ActivityPage>;
  /** How many events are stored, for /metrics. MongoDB answers from collection metadata (cheap, approximate). */
  count?(): Promise<number>;
  /** Throws if the store cannot be reached, for /readyz. */
  ping?(): Promise<void>;
}

// ---- Dedupe: one document per outbox row ---------------------------------------
// The worker delivers "at least once": if it copies a row to MongoDB and crashes before
// marking the row done, it copies the same row again later. So the copy must be idempotent.
//
// The trick: the document's _id is not random, it is MADE FROM the outbox row. An ObjectId is
// 12 bytes: 4 bytes of time (seconds) + 8 more. We put the event's time in the first 4 and the
// outbox id in the other 8. The same row always gives the same _id, and MongoDB refuses a second
// document with an _id that exists (error 11000, "duplicate key"). _id is always unique, so this
// needs no extra index, and works even before our own indexes are created.

export function outboxDocumentId(outboxId: number, at: Date) {
  const bytes = Buffer.alloc(12);
  bytes.writeUInt32BE(Math.floor(at.getTime() / 1000), 0);
  bytes.writeBigUInt64BE(BigInt(outboxId), 4);
  return new ObjectId(bytes);
}

function documentId({ at, outboxId }: { at: Date; outboxId?: number }) {
  return outboxId === undefined ? new ObjectId() : outboxDocumentId(outboxId, at);
}

/**
 * Rejects if MongoDB has not answered within `ms`. The driver can wait a long time on a connection
 * that silently stops answering; the feed and the relay would rather fail fast and try again.
 * (The slow operation may still finish later; nothing here depends on it not.)
 */
export function withinTimeout<T>(promise: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`MongoDB did not answer within ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** How long GET /activity waits for MongoDB before answering 503. */
export const activityReadTimeoutMs = 5_000;

export const maxActivityPageSize = 50;
export const defaultActivityPageSize = 20;
export const activityRetentionSeconds = 30 * 24 * 60 * 60;

export class InvalidCursorError extends Error {
  constructor() {
    super("before must be a cursor returned by a previous /activity response.");
    this.name = "InvalidCursorError";
  }
}

// ---- Cursors -------------------------------------------------------------------
// A cursor marks "the last event you saw": its time and its id, e.g. "1765027778352-6b15...".
// The next page is "everything older than that". Two events can share the same millisecond,
// so the id breaks ties; together they give every event one exact position in the order.

export function encodeCursor(event: { at: Date; _id: ObjectId }) {
  return `${event.at.getTime()}-${event._id.toHexString()}`;
}

export function decodeCursor(cursor: string) {
  const match = /^(\d{1,15})-([0-9a-f]{24})$/.exec(cursor);
  if (!match) throw new InvalidCursorError();
  return { at: new Date(Number(match[1])), id: new ObjectId(match[2]) };
}

function clampLimit(limit = defaultActivityPageSize) {
  return Math.min(Math.max(Math.trunc(limit), 1), maxActivityPageSize);
}

function toEvent({ _id, at, userId, ...rest }: ActivityDocument): ActivityEvent {
  return { id: _id.toHexString(), at: at.toISOString(), ...rest } as ActivityEvent;
}

// ---- MongoDB -------------------------------------------------------------------

/**
 * Creates the two indexes. Safe to run on every start: creating an index that already
 * exists with the same options does nothing.
 */
export async function ensureActivityIndexes(collection: Collection<ActivityDocument>) {
  // 1. "This user's events, newest first": the only query the feed makes. The _id at the
  //    end matches the tie-breaker in the sort, so pages come straight from the index.
  await collection.createIndex({ userId: 1, at: -1, _id: -1 }, { name: "user_newest_first" });
  // 2. TTL: a background task in MongoDB deletes documents whose `at` is older than 30 days.
  await collection.createIndex({ at: 1 }, { name: "expire_after_30_days", expireAfterSeconds: activityRetentionSeconds });
}

export function createMongoActivityStore(database: Db, now = () => new Date()): ActivityStore {
  const collection = database.collection<ActivityDocument>("activity");

  return {
    count: () => withinTimeout(collection.estimatedDocumentCount(), 1_000),
    ping: async () => { await withinTimeout(database.command({ ping: 1 }), 1_000); },
    async record(input, { at = now(), outboxId } = {}) {
      try {
        await collection.insertOne({ ...input, at, _id: documentId({ at, outboxId }) } as ActivityDocument);
        return true;
      } catch (error) {
        // Already copied before: the earlier copy is identical, so there is nothing to do.
        if (error instanceof MongoServerError && error.code === 11000) return false;
        throw error;
      }
    },

    async list(userId, { before, limit } = {}) {
      const size = clampLimit(limit);
      const filter: Filter<ActivityDocument> = { userId };
      if (before) {
        const cursor = decodeCursor(before);
        // Older than the cursor: an earlier time, or the same time with a smaller id.
        filter.$or = [{ at: { $lt: cursor.at } }, { at: cursor.at, _id: { $lt: cursor.id } }];
      }
      // Ask for one extra document: if it exists, there is another page.
      const documents = await collection.find(filter).sort({ at: -1, _id: -1 }).limit(size + 1).toArray();
      const page = documents.slice(0, size);
      return {
        events: page.map(toEvent),
        next_before: documents.length > size ? encodeCursor(page[page.length - 1]) : null,
      };
    },
  };
}

// ---- In memory (tests) -----------------------------------------------------------

/** Same rules as the MongoDB store, kept in an array, so tests run without a database. */
export function createMemoryActivityStore(now = () => new Date()): ActivityStore & { documents: ActivityDocument[] } {
  const documents: ActivityDocument[] = [];
  const newestFirst = (a: ActivityDocument, b: ActivityDocument) =>
    b.at.getTime() - a.at.getTime() || b._id.toHexString().localeCompare(a._id.toHexString());

  return {
    documents,
    count: async () => documents.length,
    ping: async () => {},
    async record(input, { at = now(), outboxId } = {}) {
      const _id = documentId({ at, outboxId });
      if (documents.some((document) => document._id.equals(_id))) return false;
      documents.push({ ...input, at, _id } as ActivityDocument);
      return true;
    },
    async list(userId, { before, limit } = {}) {
      const size = clampLimit(limit);
      const cursor = before ? decodeCursor(before) : undefined;
      const matching = documents
        .filter((document) => document.userId === userId)
        .filter((document) => !cursor || newestFirst(document, { ...document, at: cursor.at, _id: cursor.id }) > 0)
        .sort(newestFirst);
      const page = matching.slice(0, size);
      return {
        events: page.map(toEvent),
        next_before: matching.length > size ? encodeCursor(page[page.length - 1]) : null,
      };
    },
  };
}
