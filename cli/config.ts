// Where tk keeps the key: ~/.tk/config.json, readable by this user only.
//
// The site's address is saved next to the key, and the two are only ever used together, so a key
// for one server is never sent to another.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

export interface Config {
  url: string;
  key: string;
}

export const configPath = (env: NodeJS.ProcessEnv) => join(env.TK_CONFIG_DIR || join(homedir(), ".tk"), "config.json");

export function loadConfig(path: string): Config | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const { url, key } = JSON.parse(text);
    if (typeof url === "string" && typeof key === "string") return { url, key };
  } catch { /* fall through: the same advice fits any damage */ }
  throw new Error(`${path} is damaged. Run tk login to write it again.`);
}

/**
 * Creates an empty file, makes it private, and only then writes the key and moves it into place.
 * Writing first and restricting after would leave a moment when others could read the key, and
 * writing over an old file would keep that file's permissions.
 */
export function saveConfig(path: string, config: Config) {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    closeSync(openSync(temporary, "wx", 0o600));
    if (process.platform === "win32") restrictOnWindows(temporary);
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Windows ignores 0600. The equivalent is an access list with one entry, this user, and none inherited. */
function restrictOnWindows(path: string) {
  const { username } = userInfo();
  const account = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${username}` : username;
  execFileSync("icacls", [path, "/inheritance:r", "/grant:r", `${account}:F`], { stdio: "pipe", windowsHide: true });
}
