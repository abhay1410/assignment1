// The tk commands. run() takes everything it touches as arguments and returns the exit code, so
// tests can call it directly. Results go to stdout; everything else goes to stderr.

import { parseArgs, type ParseArgsConfig } from "node:util";
import { ApiError, createClient, NetworkError, taskStatuses, type TaskStatus } from "./client.ts";
import { configPath, loadConfig, saveConfig } from "./config.ts";
import { retryPolicy, type Retry, type Timing } from "./retry.ts";
import { formatTable, oneLine } from "./table.ts";

export const exitCodes = { success: 0, failure: 1, usage: 2 } as const;

const defaultUrl = "https://abhay1410-task-tracker.onrender.com";

export interface Io {
  env: NodeJS.ProcessEnv;
  stdout(text: string): void;
  stderr(text: string): void;
  /** The key, from a hidden prompt or from stdin. */
  readKey(): Promise<string>;
  timing: Timing;
}

/** The command was typed wrong: exit 2 and point at the help. */
class UsageError extends Error {}

interface Command {
  summary: string;
  help: string;
  options: NonNullable<ParseArgsConfig["options"]>;
  run(args: { values: Record<string, unknown>; positionals: string[] }, io: Io): Promise<void>;
}

const commands: Record<string, Command> = {
  login: {
    summary: "Save your API key on this computer",
    help: `Usage: tk login [--url <address>]

Asks for your API key without showing it, checks it with the server, then saves it in
~/.tk/config.json, readable only by you. Make a key on the tracker's API keys page.

Options:
  --url <address>  Use another server (default: ${defaultUrl})
  --key <key>      Pass the key directly. Avoid this: your shell's history keeps it.
  -h, --help       Show this help

In a script, pipe the key in:  tk login < key.txt`,
    options: { key: { type: "string" }, url: { type: "string" } },
    async run({ values, positionals }, io) {
      expectArguments(positionals, 0);
      const url = readUrl((values.url as string | undefined) ?? defaultUrl);
      if (values.key !== undefined) io.stderr("Warning: a key typed as --key stays in your shell's history. Plain `tk login` asks for it instead.\n");
      const key = cleanKey((values.key as string | undefined) ?? await io.readKey());
      const { name } = await identify(io, url, key);
      const path = configPath(io.env);
      saveConfig(path, { url, key });
      io.stdout(`Logged in to ${url} with ${name}.\nKey saved in ${path}\n`);
    },
  },
  whoami: {
    summary: "Check that your saved key works",
    help: `Usage: tk whoami [--json]

Sends your saved key to the server and shows which key it is.

Options:
  --json      Print JSON
  -h, --help  Show this help`,
    options: { json: { type: "boolean" } },
    async run({ values, positionals }, io) {
      expectArguments(positionals, 0);
      const { baseUrl: url, key } = savedLogin(io);
      const { name, matches } = await identify(io, url, key);
      const requests = matches.length === 1 ? matches[0].total : null;
      if (values.json) {
        printJson(io, {
          url, key_name: matches.length === 1 ? matches[0].name : null, key_hint: key.slice(-4), requests_last_7_days: requests,
        });
        return;
      }
      io.stdout(`Your key works: ${name}, on ${url}.\n`);
      if (requests !== null) io.stdout(`${requests} request${requests === 1 ? "" : "s"} in the last 7 days.\n`);
    },
  },
  list: {
    summary: "List your tasks",
    help: `Usage: tk list [--status <status>] [--json]

Options:
  --status <status>  Only tasks that are todo, in_progress or done
  --json             Print JSON, for scripts
  -h, --help         Show this help

Examples:
  tk list --status todo
  tk list --json | jq -r '.[].title'`,
    options: { status: { type: "string" }, json: { type: "boolean" } },
    async run({ values, positionals }, io) {
      expectArguments(positionals, 0);
      const status = values.status as string | undefined;
      if (status !== undefined && !isTaskStatus(status)) throw new UsageError(`--status must be ${taskStatuses.join(", ")}; got "${status}"`);
      const tasks = await connect(io).listTasks(status);
      if (values.json) return printJson(io, tasks);
      if (tasks.length === 0) return io.stderr("No tasks.\n");
      io.stdout(formatTable(["ID", "STATUS", "CREATED", "TITLE"],
        tasks.map((task) => [task.id, task.status, task.created_at.slice(0, 10), task.title])));
    },
  },
  add: {
    summary: "Add a task",
    help: `Usage: tk add "<title>" [-d <description>] [--json]

Options:
  -d, --description <text>  Add a description
  --json                    Print the new task as JSON
  -h, --help                Show this help

Example:
  tk add "Renew passport" -d "Photos first"`,
    options: { description: { type: "string", short: "d" }, json: { type: "boolean" } },
    async run({ values, positionals }, io) {
      const title = oneArgument(positionals, "a title");
      const task = await connect(io).addTask({ title, description: values.description as string | undefined });
      if (values.json) return printJson(io, task);
      io.stdout(`Added task ${task.id}: ${oneLine(task.title)}\n`);
    },
  },
  done: {
    summary: "Mark a task as done",
    help: `Usage: tk done <id> [--json]

Options:
  --json      Print the updated task as JSON
  -h, --help  Show this help

Example:
  tk done 12`,
    options: { json: { type: "boolean" } },
    async run({ values, positionals }, io) {
      const id = readId(positionals);
      const task = await connect(io).updateTask(id, { status: "done" });
      if (values.json) return printJson(io, task);
      io.stdout(`Done: ${task.id}: ${oneLine(task.title)}\n`);
    },
  },
  rm: {
    summary: "Delete a task for good",
    help: `Usage: tk rm <id>

Deletes the task at once. There is no undo.

Options:
  -h, --help  Show this help`,
    options: {},
    async run({ positionals }, io) {
      const id = readId(positionals);
      await connect(io).deleteTask(id);
      io.stdout(`Deleted task ${id}.\n`);
    },
  },
  search: {
    summary: "Find tasks by meaning, not exact words",
    help: `Usage: tk search "<query>" [--json]

Lists up to 10 tasks, closest in meaning first. A score near 1 is a close match. Every task gets
a score, so the last ones can be unrelated.

Options:
  --json      Print JSON, for scripts
  -h, --help  Show this help

Example:
  tk search "fix the sink"`,
    options: { json: { type: "boolean" } },
    async run({ values, positionals }, io) {
      const query = oneArgument(positionals, "what to search for");
      const found = await connect(io).searchTasks(query);
      if (values.json) return printJson(io, found);
      // Leaving tasks out silently would look like "no match", so say it; on stderr, beside the table.
      if (found.not_embedded > 0) {
        io.stderr(`Note: ${found.not_embedded} task${found.not_embedded === 1 ? " is" : "s are"} not indexed yet, so not searched.\n`);
      }
      if (found.results.length === 0) return io.stderr("No tasks found.\n");
      io.stdout(formatTable(["ID", "SCORE", "STATUS", "TITLE"],
        found.results.map((task) => [task.id, task.score.toFixed(2), task.status, task.title])));
    },
  },
};

/**
 * Checks the key, and works out which one it is. The API has no "who am I": /usage lists every key
 * of the account, so the key is matched by its last four characters. Two keys could share those,
 * and then no name is claimed.
 */
async function identify(io: Io, url: string, key: string) {
  const hint = key.slice(-4);
  const matches = (await connect(io, { baseUrl: url, key }).usage()).keys.filter((used) => used.key_hint === hint);
  return { matches, name: matches.length === 1 ? `key "${matches[0].name}" (ends in ${hint})` : `the key ending in ${hint}` };
}

function connect(io: Io, login = savedLogin(io)) {
  return createClient({ ...login, timing: io.timing, onRetry: (retry) => io.stderr(describeRetry(retry)) });
}

/** Without this, a wait looks like a hang. */
function describeRetry({ error, waitMs, attempt }: Retry) {
  const what = error instanceof NetworkError ? error.message : `The server answered ${error.status}.`;
  return `${what} Trying again in ${(waitMs / 1_000).toFixed(1)} s (attempt ${attempt} of ${retryPolicy.maxAttempts}).\n`;
}

function savedLogin(io: Io) {
  const config = loadConfig(configPath(io.env));
  if (!config) throw new Error("You are not logged in. Run tk login.");
  return { baseUrl: config.url, key: config.key };
}

const printJson = (io: Io, value: unknown) => io.stdout(`${JSON.stringify(value)}\n`);
const isTaskStatus = (value: string): value is TaskStatus => (taskStatuses as readonly string[]).includes(value);

function cleanKey(text: string) {
  // Terminals can wrap a paste in escape codes; those and outer spaces are never part of a key.
  const key = text.replace(/\x1b\[[0-9;]*[~A-Za-z]/g, "").trim();
  if (/^tk_live_[A-Za-z0-9_-]{43}$/.test(key)) return key;
  throw new Error(`That is not an API key: it has ${key.length} characters, and a key has 51 and starts with tk_live_. Nothing was saved.`);
}

function readUrl(text: string) {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new UsageError(`--url must be a full address, such as ${defaultUrl}`);
  }
  // Over plain http anyone on the network could read the key. This computer is the exception.
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new UsageError("--url must start with https://");
  return url.origin;
}

function expectArguments(positionals: string[], count: number) {
  if (positionals.length > count) throw new UsageError(`Unexpected argument: ${positionals[count]}`);
}

function oneArgument(positionals: string[], what: string) {
  if (positionals.length === 0 || !positionals[0].trim()) throw new UsageError(`Give ${what}`);
  if (positionals.length > 1) throw new UsageError(`Put ${what} in quotes: "${positionals.join(" ")}"`);
  return positionals[0];
}

function readId(positionals: string[]) {
  if (positionals.length === 0) throw new UsageError("Give the task's id; tk list shows them");
  expectArguments(positionals, 1);
  const id = Number(positionals[0]);
  if (!/^[1-9]\d*$/.test(positionals[0]) || !Number.isSafeInteger(id)) throw new UsageError(`"${positionals[0]}" is not a task id`);
  return id;
}

const generalHelp = `tk: your tasks from the command line

Usage: tk <command> [options]

Commands:
${Object.entries(commands).map(([name, { summary }]) => `  ${name.padEnd(8)}  ${summary}`).join("\n")}

tk <command> --help explains one command.
Exit codes: 0 success, 1 failure, 2 the command was typed wrong.
`;

export async function run(argv: string[], io: Io): Promise<number> {
  const [name, ...rest] = argv;
  if (name === "--help" || name === "-h" || name === "help") {
    io.stdout(generalHelp);
    return exitCodes.success;
  }
  if (name === undefined) {
    io.stderr(generalHelp);
    return exitCodes.usage;
  }
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!command) {
    io.stderr(`tk: unknown command "${name}". Run tk --help to see them all.\n`);
    return exitCodes.usage;
  }
  try {
    const { values, positionals } = parseCommandLine(rest, command);
    if (values.help) io.stdout(`${command.help}\n`);
    else await command.run({ values, positionals }, io);
    return exitCodes.success;
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(hideKeys(`tk ${name}: ${error.message}\nRun tk ${name} --help for how to use it.\n`));
      return exitCodes.usage;
    }
    const unsure = name === "add" && (error instanceof ApiError || error instanceof NetworkError) && error.mayHaveLanded;
    io.stderr(hideKeys(`tk ${name}: ${explain(error)}${unsure ? " The task may have been added anyway: check with tk list before adding it again." : ""}\n`));
    return exitCodes.failure;
  }
}

function parseCommandLine(args: string[], command: Command) {
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true, options: { ...command.options, help: { type: "boolean", short: "h" } },
    });
    return { values: values as Record<string, unknown>, positionals };
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

function explain(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401) return `your key is wrong or revoked, run tk login. (The server said: ${error.message})`;
    return `${error.message}${error.requestId ? ` (status ${error.status}, request ${error.requestId})` : ` (status ${error.status})`}${explainAttempts(error)}`;
  }
  if (error instanceof NetworkError) return error.message + explainAttempts(error);
  return error instanceof Error ? error.message : String(error);
}

const explainAttempts = ({ attempts }: ApiError | NetworkError) => (attempts > 1 ? ` Gave up after ${attempts} attempts.` : "");

/** A key pasted in the wrong place must not be repeated in an error message. */
const hideKeys = (text: string) => text.replace(/tk_live_[A-Za-z0-9_-]+/g, "tk_live_[hidden]");
