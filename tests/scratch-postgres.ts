import { randomBytes } from "node:crypto";
import pg from "pg";

/**
 * Creates an empty PostgreSQL database for one test and returns its URL. Test files run at the
 * same time; sharing one database lets one file's schema setup (ALTER TABLE, CREATE INDEX)
 * deadlock with another file's queries.
 */
export async function createScratchPostgres(serverUrl: string) {
  const name = `tracker_test_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    async drop() {
      const cleanup = new pg.Client({ connectionString: serverUrl });
      await cleanup.connect();
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    },
  };
}
