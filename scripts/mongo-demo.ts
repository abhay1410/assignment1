// Day 10, Phase 1: see MongoDB documents, BSON types, and "schema-less" with real data.
// Start MongoDB first:  docker run -d --rm --name tracker-mongo -p 127.0.0.1:27017:27017 mongo:8
// Then run:             node scripts/mongo-demo.ts
import { MongoClient } from "mongodb";

const url = process.env.MONGODB_URL ?? "mongodb://127.0.0.1:27017";
const client = new MongoClient(url, { serverSelectionTimeoutMS: 3_000 });

try {
  await client.connect();
  // A throwaway database, deleted at the end. Databases and collections are created on first write.
  const database = client.db("tracker_phase1_demo");
  const activity = database.collection("activity");

  // Three events with DIFFERENT shapes in the same collection. No CREATE TABLE, no ALTER TABLE.
  const now = Date.now();
  await activity.insertMany([
    {
      userId: 1,
      action: "created",
      taskId: 7,
      task: { title: "Call the plumber", description: "Kitchen sink keeps dripping", status: "todo" },
      at: new Date(now - 3 * 60_000),
    },
    {
      userId: 1,
      action: "updated",
      taskId: 7,
      task: { title: "Call the plumber", description: "Kitchen sink keeps dripping", status: "done" },
      changes: { status: { from: "todo", to: "done" } }, // only update events have this field
      at: new Date(now - 60_000),
    },
    {
      userId: 1,
      action: "smart_add",
      taskIds: [8, 9], // a batch: an array inside the document
      tasks: [{ title: "Buy milk" }, { title: "Buy bread" }],
      at: new Date(now),
    },
    { userId: 2, action: "created", taskId: 10, task: { title: "Someone else's task" }, at: new Date(now) },
  ]);

  // Query: user 1's events, newest first. Filters and sorts are plain objects, not SQL strings.
  const events = await activity.find({ userId: 1 }).sort({ at: -1 }).toArray();

  console.log(`User 1 has ${events.length} events (user 2's event is not included):\n`);
  for (const event of events) {
    console.log(`- ${event.action.padEnd(9)} at ${event.at.toISOString()}  fields: ${Object.keys(event).join(", ")}`);
  }

  const [newest] = events;
  console.log("\nThe newest document, exactly as the driver returns it:");
  console.dir(newest, { depth: null });

  console.log("\nBSON types: richer than JSON");
  console.log(`  _id is an ObjectId:  ${newest._id.constructor.name} ${newest._id.toHexString()}`);
  console.log(`  it contains the time it was made: ${newest._id.getTimestamp().toISOString()}`);
  console.log(`  at is a real Date:   ${newest.at instanceof Date}  (JSON would only have a string)`);
  console.log(`  taskIds is an array: ${Array.isArray(newest.taskIds)}`);

  // Reaching inside a nested document: the "dot notation" query.
  const done = await activity.countDocuments({ "task.status": "done" });
  console.log(`\nEvents whose embedded task snapshot has status "done": ${done}`);
} catch (error) {
  console.error(`Could not use MongoDB at ${url}. Is the Docker container running?`);
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.db("tracker_phase1_demo").dropDatabase().catch(() => {});
  await client.close();
}
