import { MongoClient } from "mongodb";
import { createMongoActivityStore, ensureActivityIndexes, type ActivityDocument } from "./activity.ts";

/** Database name from the URL path (mongodb+srv://.../tracker), or "tracker" when the URL has none. */
function databaseName(url: string) {
  try {
    return decodeURIComponent(new URL(url).pathname.slice(1)) || "tracker";
  } catch {
    return "tracker";
  }
}

/**
 * Connects the activity feed to MongoDB when MONGODB_URL is set. Without it the feed is off and
 * GET /activity answers 503; tasks work exactly as before.
 *
 * Nothing here waits for MongoDB: the driver connects on first use, so a MongoDB outage at startup
 * cannot stop the app from starting. Index creation runs in the background and only logs failures.
 */
export function openConfiguredActivityStore(url = process.env.MONGODB_URL?.trim()) {
  if (!url) return;
  // Give up on an unreachable server after 5 s instead of the driver's default 30 s, and on a
  // connection that stops answering after 10 s (the default is to wait forever).
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 5_000, socketTimeoutMS: 10_000, appName: "task-tracker" });
  const database = client.db(databaseName(url));
  ensureActivityIndexes(database.collection<ActivityDocument>("activity")).catch((error) => {
    console.error("Could not create the activity indexes. They will be created on the next start.", error instanceof Error ? error.message : error);
  });
  return {
    store: createMongoActivityStore(database),
    close: () => client.close(),
  };
}
