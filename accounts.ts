import { hash, truncates } from "bcryptjs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export const signupInput = z.object({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: z.string().refine((password) => [...password].length >= 8 && !truncates(password)),
});

const bcryptCost = 12;

export function createAccountStore(database: DatabaseSync) {
  const insertUser = database.prepare(`
    INSERT INTO users (email, password_hash)
    VALUES (?, ?)
    ON CONFLICT(email) DO NOTHING
    RETURNING id, email, created_at
  `);

  return {
    async signup(email: string, password: string) {
      const passwordHash = await hash(password, bcryptCost);
      return insertUser.get(email, passwordHash);
    },
  };
}
