#!/usr/bin/env node
import { run } from "./main.ts";
import { readKey } from "./read-key.ts";

// exitCode rather than exit(): exit() can cut off output still on its way down a pipe.
process.exitCode = await run(process.argv.slice(2), {
  env: process.env,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  readKey,
});
