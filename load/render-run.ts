// The gentle run against the deployed app: 10 clients sharing 5 requests a second for 15 s,
// once cold (after the free-plan service has had time to go to sleep) and once warm, right after.
//
//   node load/render-run.ts            waits 16 minutes first, so the service is asleep
//   node load/render-run.ts --no-wait  skips the wait (the "cold" run is then probably warm)
//
// Asks for an API key from the live site's API keys page (read and write). The key is typed at a
// hidden prompt (or read from load/render-key.txt) and only handed to the two runs in their environment; it is never saved.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const url = "https://abhay1410-task-tracker.onrender.com";
const waitMinutes = process.argv.includes("--no-wait") ? 0 : 16;

function askHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    process.stdout.write(question);
    const input = process.stdin;
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    let value = "";
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          input.setRawMode(false);
          input.pause();
          input.off("data", onData);
          process.stdout.write("\n");
          return resolve(value.trim());
        }
        if (char === "\u0003") { input.setRawMode(false); return reject(new Error("Cancelled")); }
        if (char === "\b" || char === "\u007f") value = value.slice(0, -1);
        else value += char;
      }
    };
    input.on("data", onData);
  });
}

// A paste can arrive wrapped in terminal escape codes (bracketed paste) or with stray spaces: keep
// only the characters a key can contain.
// Or from load/render-key.txt (git ignores it), for terminals where pasting at a prompt is awkward.
const keyFile = new URL("./render-key.txt", import.meta.url);
const typed = process.env.LOAD_API_KEY || (existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "") ||
  await askHidden("Paste your API key (it is not shown) and press Enter: ");
const key = typed.replace(/\x1b\[[0-9;]*[~A-Za-z]/g, "").replace(/[^A-Za-z0-9_-]/g, "");
if (!/^tk_live_[A-Za-z0-9_-]{43}$/.test(key)) {
  // Say what arrived without showing it: the keys page shows the same last four characters.
  console.log(`That doesn't look like a key: ${key.length} characters (a key has 51), starting "${key.slice(0, 8)}", ending "${key.slice(-4)}".`);
  console.log("Copy the whole key shown when it was created (it starts with tk_live_), or make a new one.");
  process.exit(1);
}

// Check the key now, not after the wait: a wrong key should fail in a second, not in 16 minutes.
// (This request is before the wait, so the service can still go to sleep afterwards.)
const check = await fetch(`${url}/api/v1/tasks`, { headers: { Authorization: `Bearer ${key}` } });
await check.arrayBuffer();
if (check.status !== 200) {
  console.log(`The site refused this key (${check.status}). It ends in "${key.slice(-4)}": compare it with the keys page, or make a new key with both permissions.`);
  process.exit(1);
}
console.log(`Key works (ends in "${key.slice(-4)}"). Close every tab of the site now: an open keys page checks in every 5 seconds and keeps the service awake.`);

for (let left = waitMinutes; left > 0; left--) {
  console.log(`Letting the service go to sleep: ${left} minute${left === 1 ? "" : "s"} left. (Don't open the site meanwhile.)`);
  await new Promise((done) => setTimeout(done, 60_000));
}

const script = fileURLToPath(new URL("./api-load.ts", import.meta.url));
for (const label of ["render-cold", "render-warm"]) {
  console.log(`\n=== ${label} ===`);
  const run = spawnSync(process.execPath,
    [script, "--url", url, "--connections", "10", "--duration", "15", "--warmup", "0", "--rate", "5", "--label", label],
    { stdio: "inherit", env: { ...process.env, LOAD_API_KEY: key } });
  if (run.status !== 0) { console.log(`${label} failed (exit ${run.status}); stopping.`); process.exit(1); }
}
console.log("\nBoth runs done.");
