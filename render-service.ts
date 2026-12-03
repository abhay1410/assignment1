import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const processes = ["server.ts", "worker.ts"].map((script) => ({
  script,
  child: spawn(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], { stdio: "inherit" }),
}));
let stopping = false;

function stop() {
  if (stopping) return;
  stopping = true;
  for (const { child } of processes) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);

try {
  await Promise.all(processes.map(({ script, child }) => new Promise<void>((resolve) => {
    child.on("error", (error) => {
      console.error(`Could not run ${script}.`, error);
      process.exitCode = 1;
      stop();
    });
    child.once("close", (code, signal) => {
      if (!stopping) {
        console.error(`${script} stopped unexpectedly with ${signal ?? `exit code ${code}`}.`);
        process.exitCode = 1;
        stop();
      }
      resolve();
    });
  })));
} finally {
  process.removeListener("SIGTERM", stop);
  process.removeListener("SIGINT", stop);
}
