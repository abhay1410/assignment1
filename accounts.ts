import { randomBytes } from "node:crypto";
import { compare, hash, truncates } from "bcryptjs";
import { z } from "zod";
import type { TaskDatabase } from "./database.ts";

const accountEmail = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const signupInput = z.object({
  email: accountEmail,
  password: z.string().refine((password) => [...password].length >= 8 && !truncates(password)),
});

export const loginInput = z.object({
  email: accountEmail,
  password: z.string().min(1).refine((password) => !truncates(password)),
});

const bcryptCost = 12;
// A missing account still goes through a bcrypt comparison.
const dummyPasswordHash = hash(randomBytes(32).toString("hex"), bcryptCost);

export function createAccountStore(database: TaskDatabase) {
  const insertUser = `
    INSERT INTO users (email, password_hash)
    VALUES ($1, $2)
    ON CONFLICT(email) DO NOTHING
    RETURNING id, email, created_at
  `;
  const findUser = "SELECT id, email, password_hash, created_at FROM users WHERE email = $1";

  return {
    async signup(email: string, password: string) {
      const passwordHash = await hash(password, bcryptCost);
      const [user] = await database.query(insertUser, [email, passwordHash]);
      return user;
    },
    async login(email: string, password: string) {
      const [user] = await database.query(findUser, [email]);
      const fallbackHash = await dummyPasswordHash;
      const hashToCompare = typeof user?.password_hash === "string" ? user.password_hash : fallbackHash;
      const matches = await compare(password, hashToCompare);
      if (!matches || !user || typeof user.id !== "number") {
        return;
      }
      return { id: user.id, email: user.email, created_at: user.created_at };
    },
  };
}

export function createLoginRateLimiter() {
  const windowMs = 60_000;
  const maxAttempts = 5;
  const attemptsByIp = new Map<string, number[]>();
  let nextCleanup = 0;

  return (ip: string, now = performance.now()) => {
    const cutoff = now - windowMs;
    if (now >= nextCleanup) {
      for (const [address, attempts] of attemptsByIp) {
        if (attempts[attempts.length - 1] <= cutoff) {
          attemptsByIp.delete(address);
        }
      }
      nextCleanup = now + windowMs;
    }

    const recent = (attemptsByIp.get(ip) ?? []).filter((attempt) => attempt > cutoff);
    if (recent.length >= maxAttempts) {
      return Math.ceil((recent[0] + windowMs - now) / 1000);
    }
    recent.push(now);
    attemptsByIp.set(ip, recent);
    return 0;
  };
}
