#!/usr/bin/env node
import { run } from "./main.ts";
import { readKey } from "./read-key.ts";
import { realTiming } from "./retry.ts";

// In `tk list | head`, head closes the pipe once it has enough. That is not an error.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
  process.exit();
});

// exitCode rather than exit(): exit() can cut off output still on its way down a pipe.
process.exitCode = await run(process.argv.slice(2), {
  env: process.env,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  readKey,
  timing: realTiming,
});
