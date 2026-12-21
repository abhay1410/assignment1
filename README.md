# Personal Task Tracker

A web app and REST API for saving and managing personal tasks. The TypeScript and Node.js server uses SQLite locally and supports PostgreSQL for hosted deployments. The browser uses plain HTML, CSS, and JavaScript.

## Live demo

[Open the Task Tracker](https://abhay1410-task-tracker.onrender.com/). Create an account, sign in, and add a task. The [health check](https://abhay1410-task-tracker.onrender.com/healthz) is also public.

Render’s Free plan can take about a minute to wake after 15 minutes without traffic. With hosted PostgreSQL configured, the database stores accounts and tasks independently of the Render container, so they survive its redeploys and restarts. [Render Free plan limits](https://render.com/docs/free#free-web-services)

## Architecture

A task tracker for people (browser, session cookie) and programs (API key), built over 17 days. It runs as one Render service holding two Node processes, the **API** and the **worker**, with tasks in PostgreSQL and the activity feed in MongoDB.

```mermaid
flowchart LR
  B[Browser<br/>session cookie] -->|HTTPS + WebSocket| R
  P["Program, such as the tk CLI<br/>API key"] -->|HTTPS /api/v1| R
  R[Render proxy<br/>TLS, X-Forwarded-For] --> API

  subgraph SVC["One Render free instance (render-service.ts runs both)"]
    API["API process (server.ts)<br/>request id + JSON log line<br/>rate limits, auth, scopes<br/>routes, WebSocket fan-out<br/>in memory: list cache, metrics"]
    W["Worker process (worker.ts)<br/>reminders, embeddings<br/>outbox relay, janitors"]
  end

  API -->|tasks, sessions, keys, buckets,<br/>jobs + outbox in the same transaction| PG[("PostgreSQL (Neon)<br/>+ pgvector")]
  W -->|claim jobs and outbox rows<br/>FOR UPDATE SKIP LOCKED| PG
  W -->|copy events, idempotent _id| M[("MongoDB (Atlas)<br/>activity feed")]
  API -->|read the feed| M
  API -->|Smart Add| G[Groq LLM]
```

**One request, end to end.** The Render proxy terminates TLS and adds `X-Forwarded-For`. The API gives the request an id (the caller's `X-Request-Id`, or a new one) and starts timing it. For `/api/v1` it charges the caller's address and then the key's token bucket, each one atomic `UPDATE` in PostgreSQL (Day 12's fix). It looks up the key by its SHA-256 hash, or the session cookie by its hash, and checks the scope. The route does its work: a task write commits the task, its activity event (outbox) and any reminder or embedding job in **one transaction**; a list read goes through the per-user cache. After the commit, the change is pushed to that user's open WebSockets. The answer carries `X-Request-Id`; the request leaves one JSON log line and lands in the `/metrics` counters and histogram; an unhandled error becomes a clean 500 with the id, and a row in `error_events`.

**Data stores, and why each exists**

| Store | Holds | Why this one |
| --- | --- | --- |
| **PostgreSQL** (Neon; SQLite locally and in most tests) | Users, sessions, tasks and their vectors (pgvector), API keys and usage, rate limit buckets, the `jobs` queue, the activity outbox, idempotency keys, share links (hashed), `error_events` | The source of truth. Transactions are what make "task + event + job, all or nothing" possible, so the queue and the outbox live here, next to the data they describe. `FOR UPDATE SKIP LOCKED` makes it a safe work queue for several workers. pgvector ranks search results inside the database instead of loading every vector. Rate limits live here so they survive restarts and are shared by every instance. |
| **MongoDB** (Atlas) | The activity feed: one document per change, with a snapshot of the task | An append-only, per-user history that is read newest first and expires by itself (TTL index), with documents whose shape varies by event. It is not trusted with anything the app cannot lose: the outbox in PostgreSQL is the record until the copy is done. |
| **In memory** (each API process) | The task list cache (30 s, per user), Smart Add drafts, WebSocket connections and their sequence numbers, the login attempt limiter, `/metrics` counters | Things that are cheap to lose: a restart only means a cache miss, a reconnect, or a counter starting at 0. All of it is per process, which is exactly what has to change with a second instance (below). |
| **The model in each process** | The embedding model (a 23 MB download; with it loaded in both processes the container used about 350 MB) | The API embeds search text and the worker embeds tasks, locally, with no paid API and no data leaving the service. |

**Background processes, and what happens when each dies**

| Process | Does | When it dies |
| --- | --- | --- |
| **Reminder worker** (in `worker.ts`) | Claims due `task_reminder` jobs, writes the notification, marks them done; 5 attempts with backoff, then `dead` | Reminders wait in `jobs`, nothing is lost. A job claimed mid-crash is taken again after its 60 s claim expires, and the `deliveries` row stops a double notification. The API does not notice; `tracker_jobs_oldest_due_seconds` and `/readyz` (`worker: behind`) do, and alert 3 pages after 10 minutes. |
| **Embedding worker** | Turns new or edited tasks into vectors | New tasks are left out of search, which says how many (`not_embedded`); nothing else is affected. Dead jobs are retried every 15 minutes, so no task stays unsearchable for good. |
| **Outbox relay** | Copies outbox rows to MongoDB, never gives up on one | The feed stops updating; events queue in PostgreSQL for up to 30 days and arrive late, each exactly once, at the time of the change. |
| **Janitors** | Delete old rate limit rows, usage days, outbox rows, idempotency keys and errors | Tables grow slowly. Nothing breaks for weeks. |
| **WebSocket fan-out** (inside the API) | Pushes each committed change to the user's other tabs | If the API restarts, sockets drop; the page reconnects with backoff (1 s, doubling to 30 s) and reloads the list, so it catches up. A missed event is detected by its sequence number and also reloads. |
| **The whole worker process** | All of the above | [`render-service.ts`](render-service.ts) treats either process exiting as fatal and stops the service, so Render restarts both. A crash is loud. A worker that **hangs** without exiting is the quiet case, which is why the backlog age is measured. |

**Top three failure modes, and what the system does**

1. **The task database is down or slow** (Neon outage, free-plan pause, pool exhausted). Everything that matters stops, including sign-in, since sessions live there too. What happens: requests fail fast with a clean 500 and a request id (the pool gives up after 10 s), `/readyz` says 503 `not_ready` within a second, `/metrics` says `tracker_database_up 0`, and no partial writes exist (every write is one transaction). The worker's loops log errors and keep polling, so they resume by themselves. Alert 2 pages. Day 12 showed the subtler version: one hot row made the pool queue up, fixed with atomic updates.
2. **The worker stops doing its work** (crash, hang, or the model failing to load). The API looks perfectly healthy while reminders go late and the feed freezes. The load run showed how fast it builds: about 200 waiting outbox events a second at 1,400 requests a second. What happens: all work is durable in PostgreSQL and claimed with expiring claims, so nothing is lost and a restart catches up in order. The backlog age is a metric, `/readyz` reports `behind`, and alert 3 pages.
3. **The free instance itself:** it sleeps after 15 minutes idle (a cold start takes tens of seconds, and reminders due while asleep fire late), it has a fraction of a CPU, and the two processes hold the model twice, about 350 MB of 512 MB. A memory spike can get the whole service killed. What happens: Render restarts it and the durable queues mean nothing is lost, only late. Nothing in the code can fix this; it is the first thing to change.

MongoDB being down is deliberately not on the list: task writes never touch it, the feed answers 503 after 5 seconds, `/readyz` says `degraded` but keeps serving, and the outbox holds the events until it is back.

**What I would change first at 10x traffic**

1. **Move off the single free instance:** the API as its own always-on service with two or more instances, and the worker as a separate background worker. This comes first because it is the actual limit, measured: the code served 1,400 requests a second on a laptop, while Render's free instance gave a warm p50 of 122 ms at 5 requests a second, sleeps, and shares 512 MB between two copies of the model. Every other improvement is capped by it. It also removes failure mode 3, and it means a worker crash or a busy embedding batch can no longer take the API down with it.
2. **Redis, because of item 1.** With two API instances, everything "in memory" above breaks in a specific way. A write on instance A leaves B's cache serving an old list for up to 30 s and never reaches sockets connected to B, and the login limiter counts per instance. Redis Pub/Sub carries each committed change to every instance (to fan out to its sockets and clear its cache), and a shared Redis cache and limiter replace the per-process ones.
3. **Fewer database round trips per API request.** After Day 12's fix, each `/api/v1` request still makes four short trips one after another (address bucket, key lookup, key bucket, usage count). Measure first, then fold them into one statement, then size the pool from data. That raises what each instance can do, which only matters once item 1 lets the instances exist.
4. **One copy of the embedding model:** a small embedding service, or a hosted embeddings API, instead of a copy in every process.

The full reasoning for each piece is in its own section below: [reminders](#scheduling-reminders), [WebSockets](#websocket-connections), [cache](#task-list-cache), [search](#semantic-search), [activity feed](#activity-feed), [public API](#for-developers), [CLI](#cli), [share links](#share-links), [export and import](#export-and-import), [accessibility](#accessibility), [load testing](#load-testing), [observability](#observability).

## Run it locally

Use Node.js 24 or newer. From the project directory, run:

```powershell
npm ci
npm start
```

Open [http://127.0.0.1:8000/](http://127.0.0.1:8000/) in your browser. Choose **Create an account**, then sign in with your email and password. The tracker shows your account email in the header. Use **Sign out** to end the browser session. Use the PowerShell or curl examples below to work with the API from a terminal.

The app creates `tasks.sqlite` on first start and stores your tasks there across restarts.

![Task Tracker showing the signed-in account, task list, status filters, and task forms](docs/task-tracker.png)

## Run in Docker

From the project directory with Docker running, build the image and start a container:

```powershell
docker build -t task-tracker .
docker run --rm --publish 127.0.0.1:8000:8000 task-tracker
```

The image uses Node.js 24 on Debian slim and runs as the unprivileged `node` user. It uses Debian rather than Alpine because the semantic search model runs on onnxruntime, whose Linux build needs glibc. On Alpine the model fails to load (`ld-linux-x86-64.so.2` is missing), so search would answer `503`. Copying the package files before `npm ci` lets Docker reuse the dependency layer when only application code changes. `.dockerignore` keeps local dependencies, `.env` files, and SQLite databases out of the build.

| Variable | Purpose |
| --- | --- |
| `HOST` | Address Node listens on. Defaults to `127.0.0.1` locally and `0.0.0.0` in Docker. |
| `PORT` | Port Node listens on. Defaults to `8000` and can be set by the host. |
| `PUBLIC_URL` | The site's address in [share links](#share-links), such as `https://tracker.example.com`. Unset: the address the request came to, which is right on Render. |
| `DATABASE_URL` | PostgreSQL connection URL. Set it privately in Render to use hosted storage. |
| `TASKS_DB_PATH` | SQLite file path. Docker defaults to `/app/data/tasks.sqlite`. |
| `TASKS_CACHE` | Set to `0` to disable the task list cache. The cache is on by default. |
| `COOKIE_SECURE` | Set to `1` for HTTPS deployments so browsers only send the session cookie over a secure connection. |
| `GROQ_API_KEY` | Optional key for Smart Add. Supply it at runtime. |
| `MONGODB_URL` | MongoDB connection URL for the activity feed. Set it privately in Render; never commit it. The API and the worker both read it: the API queues events in the outbox, the worker copies them. Without it the feed is off. |
| `TRUST_PROXY_HOPS` | How many proxies in front of the app add to `X-Forwarded-For`, so the login limit and the API's per-address rate limit see real addresses (Render: `3`). `0` (the default) ignores the header. See [For developers](#for-developers). |
| `ADMIN_TOKEN` | The bearer token for `GET /admin/errors`, the stored error log. Unset: that endpoint does not exist. On Render the Blueprint generates it. See [Errors](#errors-a-clean-500-and-a-table-that-remembers). |
| `LOG_LEVEL` | The lowest log level written: `debug`, `info` (default), `warn`, `error` or `silent`. See [Logs](#logs-one-json-object-per-line). |
| `READY_MAX_JOB_DELAY_SECONDS` | How long a due job may wait before `/readyz` reports the worker as `behind` (default `300`). |
| `MODEL_CACHE_DIR` | Folder for the downloaded search model. Defaults to `~/.cache/task-tracker-models`, outside the repository. |

`GET /healthz` returns `200` with `{"ok":true}` without a session. A host can call it to check that the server has started and can answer HTTP requests. `GET /readyz` also checks the databases and the worker, and answers `503` when the task database is down; see [Liveness and readiness](#liveness-and-readiness-healthz-and-readyz).

## Deploy to Render

The [Render Blueprint](render.yaml) builds the Dockerfile from `main` on the Free plan, checks `/healthz`, and sets `COOKIE_SECURE=1` for HTTPS.

Render is connected to the GitHub repository and uses **On Commit** for `main`. A push to `main` triggers a new Docker deployment. The **Deploys** page shows the commit, what triggered the deploy, and whether it went live. [Render deployment docs](https://render.com/docs/deploys#automatic-deploys)

### Set up persistent storage

Create a Neon Free PostgreSQL project and copy its TLS-enabled connection URL from the **Connect** dialog. In Render, open the tracker service’s **Environment** tab and add the URL as the `DATABASE_URL` secret. Apply it on the next deploy. The server creates its tables on first start and logs `"message":"Task API listening"` with `"database":"postgres"` when it is ready. [Connect to Neon](https://neon.com/docs/connect/connect-from-any-app) · [Render environment variables](https://render.com/docs/configure-environment-variables)

The first switch from hosted SQLite starts with an empty PostgreSQL database. Create a live account after that deploy. Local development continues to use its own `tasks.sqlite` file by default.

### Schema setup during a deploy

A deploy starts the new instance while the old one, worker included, is still running against the same database. The new instance's schema setup and the old worker's job claims used to be able to **deadlock**. Setup takes `tasks` first (`ALTER TABLE … ADD COLUMN IF NOT EXISTS` locks the table exclusively even when the column exists) and `jobs` second (`CREATE INDEX IF NOT EXISTS`). A claim takes `jobs` first (it updates the job) and `tasks` second (it reads the task). Each ends up waiting for the other, and PostgreSQL cancels one with `deadlock detected`. A test that recreates this made the new instance fail to start 3 times out of 3. On Render that is a failed deploy.

[`setUpSchema`](postgres.ts) now does three things:

1. **Skip when nothing changed.** A fingerprint of the schema statements is stored in a `schema_version` table. If it matches, setup runs no DDL at all, so there is nothing to deadlock with. That covers every start except the first one after the schema itself changes.
2. **Wait at most 1 second for a lock** (`SET LOCAL lock_timeout`). While setup waits, it holds `tasks` exclusively, and every task query in the running app waits behind it. A short limit keeps that pause short.
3. **Retry.** A deadlock (`40P01`) or a lock wait that ran out (`55P03`) rolls setup back, which releases its locks so the worker can finish. Setup tries again half a second later, up to 20 times, and logs each retry.

Tests in [`tests/postgres-schema-setup.test.ts`](tests/postgres-schema-setup.test.ts) cover each case:

- A deploy with no schema change starts in about 0.1 s next to an open claim.
- The deadlock case: setup retries, and both the new instance and the worker's claim succeed.
- A slow worker transaction: the running app's task reads never wait more than about a second at a time while setup waits.

The embedding backfill ("queue a job for tasks without a vector") is data, not schema, so it still runs on every start.

## Create an account

`POST /auth/signup` accepts an email and password and returns `201` with the new account's ID, email, and creation time. The server trims and lowercases email addresses. Passwords must have at least eight characters and fit within bcrypt's 72-byte UTF-8 limit. The database stores a salted bcrypt hash with cost 12.

```powershell
'{"email":"learner@example.com","password":"learning-only-passphrase"}' | curl.exe -i --json '@-' http://127.0.0.1:8000/auth/signup
```

An email already in use returns `409`. Invalid signup fields return `422`.

## Log in and check your session

`POST /auth/login` checks the password with bcrypt and returns `200` with the signed-in account. The `Set-Cookie` response header contains a random session ID. The database records its hash, the account ID, and a 24-hour expiry. The browser sends the cookie back on eligible requests. Use `GET /auth/me` to check which account is signed in and `POST /auth/logout` to revoke the session.

The cookie uses `HttpOnly` to keep it out of browser scripts and `SameSite=Lax` to restrict it on cross-site requests. Set `COOKIE_SECURE=1` when serving the app over HTTPS so the browser sends the cookie only over a secure connection. Leave this setting unset for local HTTP.

Wrong passwords and unknown emails both return `401` with `Invalid email or password.` Login performs a bcrypt comparison in either case so looking up an unknown account does comparable work.

Each IP address can make five login attempts per minute. Further attempts receive `429 Too Many Requests` and a `Retry-After` header with the time to wait in seconds.

Use the port printed when the server starts. In PowerShell, `-SessionVariable` saves the cookie so `-WebSession` can send it with the next request.

```powershell
$api = 'http://127.0.0.1:8000'
$credentials = '{"email":"learner@example.com","password":"learning-only-passphrase"}'
Invoke-RestMethod -Method Post -Uri "$api/auth/login" -ContentType 'application/json' -Body $credentials -SessionVariable trackerSession
Invoke-RestMethod -Uri "$api/auth/me" -WebSession $trackerSession
```

## Private tasks and existing data

Every `/tasks` route requires a valid session, including Smart Add. The server reads the account ID from that session and uses it as `user_id` when creating a task or looking one up. Without a session, the API returns `401`. A task owned by another account returns the same `404` as a missing task, which keeps its existence private.

On the first start after upgrading from the single-user version, SQLite renames the old task table to `legacy_tasks` in the same file. New accounts start with empty task lists. The archive is kept locally and is outside the task API. Existing accounts and sessions carry over.

`SameSite=Lax` keeps the session cookie off cross-site form `POST` requests. This helps stop another website from making authenticated changes, such as signing you out, on your behalf.

## Smart Add

Create a Groq API key in the [Groq console](https://console.groq.com/). In the project folder, create a file named `.env` next to `package.json` and add this line with your own key:

```dotenv
GROQ_API_KEY=your_key_here
```

The server reads the key from `process.env.GROQ_API_KEY`. Git ignores `.env`. Restart the server after adding or changing the key.

Enter a sentence such as **Buy milk from the market and call the plumber about the kitchen sink leak** in **Smart Add**, then click **Add with AI**. The tracker asks Groq's GPT-OSS 20B model for up to five tasks in a fixed JSON format. The prompt explains how to divide the sentence into titles and descriptions. Zod checks each suggestion, and the server drops any description that just repeats its title. Tasks saved from a validated Groq suggestion get an **AI** badge.

If the key is missing, the model fails to respond, or the reply is invalid, Smart Add saves your original sentence as a regular task without an AI badge. The server allows up to five seconds for the Groq call.

With the PowerShell session from the login example, inspect a suggestion before saving it:

```powershell
$text = '{"text":"Buy milk from the market and call the plumber about the kitchen sink leak"}'
$reply = Invoke-WebRequest -Method Post -Uri "$api/tasks/parse?multiple=true" -ContentType 'application/json' -Body $text -WebSession $trackerSession
$reply.Content
```

The server logs the Groq call time in milliseconds. The parse response also includes it in the `Server-Timing` header, for example `groq;dur=318`.

## Endpoints

| Method | Path | Result |
| --- | --- | --- |
| `GET` | `/` | Open the private task tracker or redirect to sign-in. |
| `GET` | `/login`, `/signup` | Open the browser sign-in or signup form. |
| `GET` | `/api-keys` | Open the API keys page, or redirect to sign-in. |
| Various | `/api/keys`, `/api/v1/...` | The public API and its keys. See [For developers](#for-developers). |
| `GET` | `/healthz` | Check whether the server is responding. Returns `200` without a session. |
| `GET` | `/readyz` | Check whether the server can do its work: the task database, MongoDB when configured, and the worker's backlog. `200` (`ready` or `degraded`) or `503` (`not_ready`). |
| `GET` | `/metrics` | Counters, latency histograms and queue sizes in Prometheus text format. Needs `ADMIN_TOKEN` as a bearer token when it is set. |
| `GET` | `/admin/errors` | Stored errors, newest first. Needs `ADMIN_TOKEN` as a bearer token; `404` when it is not set. |
| `GET` | `/ws` | Open a WebSocket with a valid session. Returns `101` on upgrade, `401` without a session, or `426` for a plain HTTP request. |
| `POST` | `/auth/signup` | Create an account. Returns `201` with public account fields. |
| `POST` | `/auth/login` | Sign in. Returns `200` with the account and sets a session cookie. |
| `GET`, `HEAD` | `/auth/me` | Check which account is signed in. Returns `401` without an active session. |
| `POST` | `/auth/logout` | End an active session and clear its cookie. Returns `204`. |
| `POST` | `/tasks` | Create a task. Returns `201` with the new task and its address in `Location`. |
| `POST` | `/tasks/parse` | Send `{text}` and get a suggested `{title, description}`. Add `?multiple=true` to get `{tasks: [...]}`. |
| `GET` | `/notifications` | List the signed-in user's notifications. |
| `GET` | `/activity` | List the signed-in user's activity, newest first. Add `?limit=` (up to 50) and `?before=<next_before>` for older pages. Returns `503` if the feed is off or MongoDB is unreachable. |
| `POST`, `GET`, `DELETE` | `/tasks/{id}/share` | Share a task read-only by link, see its link, or revoke it. See [Share links](#share-links). |
| `GET` | `/shared/{token}` | The read-only page of a shared task. No account needed. |
| `GET` | `/tasks/export` | Download every task as a versioned JSON file. See [Export and import](#export-and-import). |
| `POST` | `/tasks/import` | Import such a file, all or nothing. Add `?dry_run=true` to preview without writing. |
| `GET` | `/tasks/search?q=` | Rank the signed-in user's tasks by meaning. Returns `200` with scores, or `503` if the model is unavailable. |
| `GET` | `/tasks` | List tasks in ID order. Returns `200` with an array. |
| `GET` | `/tasks/{id}` | Read one task. Returns `200` with the task. |
| `PUT` | `/tasks/{id}` | Replace the task's editable fields. Returns `200` with the updated task. |
| `PATCH` | `/tasks/{id}` | Update the fields you send. Returns `200` with the updated task. |
| `DELETE` | `/tasks/{id}` | Delete a task. Returns `204` with an empty body. |
| `HEAD` | `/tasks` or `/tasks/{id}` | Get the status and headers for the corresponding `GET` request. |

Creating or replacing a single task requires a non-empty `title`. An omitted `description` becomes `null`, and an omitted `status` becomes `todo`. Status must be `todo`, `in_progress`, or `done`. The database assigns `id` and `created_at` when it creates the task.

After a successful parse, the server keeps the validated suggestions for up to five minutes and returns a one-use code in the `Smart-Add-Token` header. The same account can send `{"smartAddToken":"..."}` to `POST /tasks` to save those suggestions. The server assigns `source: "smart_add"` in the saved task response. A single task returns `201` with its address in `Location`. Several tasks are saved together and return `201` with `{tasks: [...]}`.

`PATCH` accepts any combination of `title`, `description`, `status`, and `remind_at`, with at least one field required. Omitted fields keep their current values. Send `{"description":null}` to clear a description. Both update methods keep the task's ID and creation time.

A missing task or unknown path returns `404`. Using an unsupported method on a task route returns `405` with an `Allow` header listing the supported methods. Invalid task fields or query values return `422`. Malformed JSON returns `400`. Requests with a body for `POST`, `PUT`, or `PATCH` must use `Content-Type: application/json` and stay within 64 KiB.

## Filter and paginate

`GET /tasks?status=done&limit=2&offset=2` reads finished tasks in ID order, skips the first two matches, and returns up to two more. `limit` is a positive whole number and `offset` starts at zero. All three query options are optional. `GET /tasks` returns the full list.

## Try it with curl in PowerShell

Log in with your account and save the cookie to a temporary file. When you create a task, look for `201 Created` and a `Location` header. Use the ID from that header in the next commands, where the example uses `1`.

```powershell
$api = 'http://127.0.0.1:8000'
$cookies = Join-Path ([IO.Path]::GetTempPath()) 'tracker-session.txt'
'{"email":"learner@example.com","password":"learning-only-passphrase"}' | curl.exe -i --cookie-jar $cookies --json '@-' "$api/auth/login"
'{"title":"Buy milk","description":"Two cartons"}' | curl.exe -i --cookie $cookies --json '@-' "$api/tasks"
curl.exe -i --cookie $cookies "$api/tasks/1"
'{"status":"done"}' | curl.exe -i --cookie $cookies -X PATCH --json '@-' "$api/tasks/1"
curl.exe -i --cookie $cookies "$api/tasks?status=done&limit=2&offset=0"
curl.exe -i --cookie $cookies -X POST "$api/auth/logout"
```

## For developers

The tracker has a public REST API at `/api/v1`. Use it to read and change your tasks from a script, a command-line tool, or an automation service. It uses the same tasks you see in the browser, with the same privacy: a key can only ever reach the tasks of the account that made it.

All examples use the live site. Run them in Bash, macOS Terminal, or Git Bash; in PowerShell, type `curl.exe` instead of `curl` and put the whole command on one line.

```bash
export TRACKER_KEY=tk_live_...   # your key, from the API keys page
curl https://abhay1410-task-tracker.onrender.com/api/v1/tasks \
  -H "Authorization: Bearer $TRACKER_KEY"
```

### Authentication

The API authenticates requests with **API keys**. Sign in, open **API keys** (top right of the tracker, or `/api-keys`), and choose **Create key**. Give the key a name you will recognise, choose its permissions, and choose when it expires.

Send the key in the `Authorization` header of every request:

```
Authorization: Bearer tk_live_your_key_here
```

A key is shown **once**, when you create it. The tracker stores only a SHA-256 fingerprint of it, so nobody (us included) can show it to you again. If you lose a key, revoke it and create another.

Keep keys secret. Do not put them in code you commit, in a web page, or in a URL; store them in an environment variable or a secrets manager. Anyone with a key can do what its permissions allow until it expires or you revoke it.

Requests from the signed-in browser also work: the session cookie counts as the account owner, with every permission and no rate limit. A request that sends both uses the key.

### Permissions (scopes)

Each key has one or both of these scopes. Give a key only what it needs: a dashboard that only displays tasks should get `tasks:read` alone.

| Scope | Allows |
| --- | --- |
| `tasks:read` | `GET` and `HEAD` on `/api/v1/tasks`, `/api/v1/tasks/search`, `/api/v1/tasks/shares`, `/api/v1/tasks/export`, `/api/v1/tasks/{id}` and `/api/v1/tasks/{id}/share` |
| `tasks:write` | `POST`, `PUT`, `PATCH` and `DELETE` on `/api/v1/tasks`, `/api/v1/tasks/{id}` and `/api/v1/tasks/{id}/share`, and `POST` on `/api/v1/tasks/import` |

`GET /api/v1/usage` needs no scope: any working key can read its owner's usage. Calling a route without its scope returns `403` with the code `missing_scope`. Scopes are checked on the server for every request.

### Tasks

A task looks like this:

```json
{
  "id": 1,
  "title": "Renew passport",
  "description": "Photos first",
  "status": "todo",
  "created_at": "2026-12-07T20:42:33.776Z"
}
```

`status` is `todo`, `in_progress` or `done`. A task with a reminder also has `remind_at`, and a task made by Smart Add has `"source": "smart_add"`.

| Method | Path | Does | Returns |
| --- | --- | --- | --- |
| `GET` | `/api/v1/tasks` | List your tasks in ID order. Optional `?status=`, `?limit=`, `?offset=`. | `200` and an array |
| `POST` | `/api/v1/tasks` | Create a task. `title` is required; `description`, `status` and `remind_at` are optional. | `201`, the task, and its URL in `Location` |
| `GET` | `/api/v1/tasks/{id}` | Read one task. | `200` and the task |
| `PUT` | `/api/v1/tasks/{id}` | Replace the editable fields. | `200` and the task |
| `PATCH` | `/api/v1/tasks/{id}` | Change only the fields you send. | `200` and the task |
| `DELETE` | `/api/v1/tasks/{id}` | Delete the task. | `204` and no body |
| `GET` | `/api/v1/tasks/search?q=` | Rank your tasks by [meaning](#semantic-search). `q` is 1 to 500 characters; optional `?limit=`, 10 by default and at most 50. | `200`, `results` with a `score` each, and `not_embedded`: tasks too new to be searched. `503` with `Retry-After` if the language model is unavailable. |

Create a task:

```bash
curl https://abhay1410-task-tracker.onrender.com/api/v1/tasks \
  -H "Authorization: Bearer $TRACKER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"title":"Renew passport","description":"Photos first"}'
```

List what is still to do, ten at a time:

```bash
curl "https://abhay1410-task-tracker.onrender.com/api/v1/tasks?status=todo&limit=10" \
  -H "Authorization: Bearer $TRACKER_KEY"
```

Mark it done:

```bash
curl -X PATCH https://abhay1410-task-tracker.onrender.com/api/v1/tasks/1 \
  -H "Authorization: Bearer $TRACKER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"status":"done"}'
```

Delete it:

```bash
curl -X DELETE https://abhay1410-task-tracker.onrender.com/api/v1/tasks/1 \
  -H "Authorization: Bearer $TRACKER_KEY"
```

Request bodies must be JSON with `Content-Type: application/json`, at most 64 KiB. The field rules are the same as for the browser's `/tasks` routes, described in [Endpoints](#endpoints).

#### Creating a task safely: `Idempotency-Key`

If the connection drops before you get the answer to a `POST`, you cannot tell whether the task was created. Send an `Idempotency-Key` header and you do not need to know: repeat the request with the same key, and you get the original answer instead of a second task.

```bash
curl https://abhay1410-task-tracker.onrender.com/api/v1/tasks \
  -H "Authorization: Bearer $TRACKER_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 5f0c1c9e-3a51-4c55-9d0e-0d6a0f8f5b11" \
  -d '{"title":"Renew passport"}'
```

- Make a new random UUID for each task you want to create, and reuse it only to retry that request. Keys are 1 to 255 visible ASCII characters.
- A repeated request answers `201` with the original task, as it was when created, and the header `Idempotent-Replayed: true`.
- Keys belong to your account, not to one API key, and are remembered for 24 hours.
- The same key with a different body is a `422` with the code `idempotency_key_reused`.
- Only successes are remembered. After an error, the retry runs as if it were the first.

How it works: the key, the task and the saved answer are written in one transaction ([`idempotency.ts`](idempotency.ts)), so a crash cannot leave one without the others. Two copies arriving together are settled by the table's primary key: the second waits for the first to finish, then replays its answer.

### Usage

`GET /api/v1/usage` returns how many requests each of your keys made on each of the last 7 days (UTC, today included). Every day is listed, with `0` for quiet days, so you can chart it directly.

```bash
curl https://abhay1410-task-tracker.onrender.com/api/v1/usage \
  -H "Authorization: Bearer $TRACKER_KEY"
```

```json
{
  "object": "usage",
  "from": "2026-12-01",
  "to": "2026-12-07",
  "keys": [
    {
      "id": 1, "name": "Laptop CLI", "key_hint": "IUPs", "total": 7,
      "days": [
        { "date": "2026-12-01", "requests": 0 },
        { "date": "2026-12-07", "requests": 7 }
      ]
    }
  ]
}
```

(Days 2 to 6 are left out above to keep it short.) The API keys page shows each key's total `request_count` and `last_used_at` as well. Every request counts, including ones refused by the rate limit.

### Rate limits

Each key may make **60 requests a minute**, in bursts of up to **10**. Think of a bucket of 10 tokens: each request takes one, and one token comes back every second. A script that makes one request a second never waits; a script can make 10 quick requests, then has to slow down.

Every response to a key carries its current state:

| Header | Meaning |
| --- | --- |
| `X-RateLimit-Limit` | The bucket's size: `10`. |
| `X-RateLimit-Remaining` | Requests you can make right now. |
| `X-RateLimit-Reset` | Seconds until the bucket is full again. |

When the bucket is empty the API answers `429 Too Many Requests` with a `Retry-After` header: the number of seconds to wait before trying again.

```json
{"error":{"type":"rate_limit_error","code":"rate_limited","message":"Too many requests with this API key. Try again in 1 s."}}
```

Handle a `429` by waiting `Retry-After` seconds and retrying. Do not retry immediately in a loop: refused requests still count toward your usage.

There is a second, looser limit per network address: **120 requests a minute, in bursts of 20**, across all keys used from that address. A `429` with the code `ip_rate_limited` means this one. You will only meet it if you run several busy keys from one machine.

### Errors

The API uses ordinary HTTP status codes. `2xx` means it worked, `4xx` means something about the request needs to change, and `5xx` means the server had a problem. Every error body has the same shape:

```json
{"error":{"type":"authentication_error","code":"api_key_revoked","message":"This API key has been revoked."}}
```

`type` says which kind of error it is, `code` (when present) says exactly what happened and is safe to compare in code, and `message` is written for a person and may change. Each response also has a `Request-Id` header (the same value as `X-Request-Id`), and every error body a `request_id`; include it when you report a problem.

| Status | `type` | When |
| --- | --- | --- |
| `400` | `invalid_request_error` | The body is not valid JSON. |
| `401` | `authentication_error` | No key, or a key that is wrong, revoked or expired. Codes: `missing_api_key`, `invalid_authorization_header`, `invalid_api_key`, `api_key_revoked`, `api_key_expired`. |
| `403` | `permission_error` | The key lacks the scope this route needs. Code: `missing_scope`. |
| `404` | `not_found_error` | No such task, or it belongs to another account (the API does not say which), or no such endpoint. |
| `405` | `invalid_request_error` | The method is not supported here. The `Allow` header lists the ones that are. |
| `422` | `invalid_request_error` | A field is wrong, for example an empty `title`. Codes for the [`Idempotency-Key`](#creating-a-task-safely-idempotency-key) header: `invalid_idempotency_key`, `idempotency_key_reused`. |
| `429` | `rate_limit_error` | Too many requests. Codes: `rate_limited`, `ip_rate_limited`. |
| `5xx` | `api_error` | Something went wrong on our side. Retry later. |

### Managing keys

The API keys page lists each key with its name, last four characters, permissions, creation date, last use and request count. The key itself is never shown again. From the page you can:

- **Rotate** a key: you get a new key with the same name, permissions and expiry, and the old key keeps working for 24 hours (or until it was due to expire, if that is sooner). Use this to replace a key without downtime: paste the new key into each program during that day.
- **Revoke** a key: it stops working on the very next request. Use this when a key may have leaked.

Keys are managed only by a signed-in person, never by another key, so a leaked key cannot make itself new ones. The page uses these routes with the session cookie:

| Method | Path | Does |
| --- | --- | --- |
| `GET` | `/api/keys` | List your keys, newest first, revoked ones included. |
| `POST` | `/api/keys` | Create a key from `{"name", "scopes", "expires_at"}`. `expires_at` is an ISO date and time with a timezone, or `null` for never. Returns `201` and the key, once. |
| `POST` | `/api/keys/{id}/rotate` | Rotate a key. Returns `201` and the new key, once. `409` if the key is revoked, expired or already rotated. |
| `DELETE` | `/api/keys/{id}` | Revoke a key. Returns `204`. |

### How it is built, and why

- **Keys are hashed with SHA-256, not bcrypt.** Passwords use bcrypt because it is slow, which makes guessing a weak password expensive. A key is 32 random bytes (2^256 possibilities), so there is nothing to guess, and a fast hash is just as safe. It also lets every request find its key with one indexed lookup. If the database leaked, the hashes could not be used to call the API.
- **Keys, not JWTs.** A signed token is checked without the database, which is also why it cannot be revoked before it expires. Looking up the key on every request is what makes revoking instant.
- **The rate limit lives in the database.** Each key's row stores two numbers: tokens left and when. The refill is worked out from the time that has passed, so nothing ticks in the background. The limit survives a restart and is shared by every instance of the app. A token is taken with one `UPDATE … WHERE` at least one token is available, and the database does the refill arithmetic itself; PostgreSQL locks the row for that one statement, so two requests at the same moment cannot both take the last token.
- **The cost of that lock, and how it would scale.** Locking the key's row makes every request by one key wait its turn: a very busy key becomes a queue, and each request pays a database write before it does any work. The first version held the lock across a whole read-decide-write transaction, and the [load test](#load-testing) measured exactly this queue; taking the token in one statement made it about 2.5 times faster under load. At this app's limit (10 at once, 1 a second) the queue never grows past a few requests, so correctness wins. With a much higher limit or much more traffic, I would move the bucket out of the database row: keep the token count in Redis and take tokens with one atomic command (a small Lua script doing the same arithmetic), so requests never wait on a row lock. Usage counting would move off the request path too: each instance adds to counters in memory and flushes them every few seconds with one `UPDATE ... SET request_count = request_count + n` per key, and one upsert per key per day. The price is that a crash can lose a few seconds of counts and the limit can be slightly loose between instances, which is fine for metering but is why the limit itself would live in Redis and not in memory.
- **Why a second limit per address.** The key limit alone has two gaps. Keys are free, so someone could make ten keys and get ten times the limit. And requests with made-up keys never reach a key's bucket at all, yet each one costs a database lookup. The address limit is checked first, before the key is even looked up, and closes both gaps. It is deliberately looser than the key limit, because many honest people can share one address (an office, a university, a mobile network), so a strict limit would punish them for each other. Addresses are stored only as SHA-256 hashes, and the worker deletes a bucket once it would be full again.
- **Trusting `X-Forwarded-For` safely.** Behind Render's load balancer, every connection comes from the balancer, and the caller's real address is in `X-Forwarded-For`. Clients can send that header too, with anything in it, so the app trusts only the entries added by its own proxies: the last `TRUST_PROXY_HOPS` of them. Locally that setting is `0` and the header is ignored. The first time the app sees the header while it is ignored, it logs how many entries it had, which tells you the number to set.

## CLI

`tk` is the tracker from a terminal: a program that knows only the [public API](#for-developers), like anyone else's would. It has no dependencies, only Node 24. It lives in [`cli/`](cli), in this repository, because a change to the API and the client change it needs can then be tested and reviewed together.

### Install

```powershell
git clone https://github.com/abhay1410/assignment1.git
cd assignment1
npm.cmd install -g ./cli
```

This puts `tk` on your `PATH` as a link to the folder, so keep the folder; a `git pull` there updates `tk`. `npm.cmd uninstall -g tracker-cli` removes it. (On macOS and Linux, type `npm`.)

Then make a key on the tracker's **API keys** page, with both permissions, and log in:

```
$ tk login
Paste your API key (it is not shown) and press Enter:
Logged in to https://abhay1410-task-tracker.onrender.com with key "Laptop" (ends in IgBs).
```

### Use

| Command | Does |
| --- | --- |
| `tk login` | Ask for a key without showing it, check it, save it. `--url` uses another server, such as `http://127.0.0.1:8000`. |
| `tk whoami` | Check that the saved key works, and say which one it is. |
| `tk list [--status todo\|in_progress\|done]` | List tasks. |
| `tk add "title" [-d description]` | Add a task. |
| `tk done <id>` | Mark a task as done. |
| `tk rm <id>` | Delete a task. There is no undo. |
| `tk search "query"` | Find tasks by [meaning](#semantic-search). |

`tk --help` lists the commands and `tk <command> --help` explains one.

```
$ tk search "fix the sink"
ID  SCORE  STATUS  TITLE
1   0.54   todo    Call the plumber
2   0.33   done    Buy milk
```

**In scripts.** `--json` (on every command but `login` and `rm`) prints JSON, and for tasks that is what the API sent. Results go to stdout; errors and notes ("No tasks.", "Trying again in 1.0 s") go to stderr, so a pipe only ever carries results. The exit code is `0` for success, `1` for a failure and `2` for a command typed wrong.

```bash
tk list --status todo --json | jq -r '.[].title'
tk login < key.txt        # no prompt: the key comes from stdin
```

### Where the key is kept

In `~/.tk/config.json`, readable only by you: mode `0600`, or on Windows, where that mode does nothing, an access list with your account as its only entry. The file is made private before the key is written into it, and a key the server refuses is never saved. The server's address is stored next to the key and the two are used together, so a key is never sent to another server; plain `http://` is accepted only for this computer.

`--key <key>` works too, with a warning: the shell keeps it in its history. An OS keychain would also encrypt the key at rest and could ask before a program reads it. With a file, any program running as you can read it. I kept the file because it needs no native dependency; a key can be limited to the scopes it needs and revoked in one click.

### When something goes wrong: retries

| What happened | What `tk` does |
| --- | --- |
| `429` | Waits what `Retry-After` says, then tries again. Never earlier than asked. |
| `5xx` | Waits up to 1, 2, then 4 seconds. The wait doubles to give the server room, and half of it is random (jitter), so that clients that failed together do not all come back together. A longer `Retry-After` is respected. |
| No connection, or it dropped | The same waits. |
| `401` | Fails at once: "your key is wrong or revoked, run tk login". |
| Any other `4xx` | Fails at once. Asking again cannot fix it. |

At most 4 attempts, and none starts more than 2 minutes after the first. Then it fails, says how often it tried, and gives the request id to look up in the logs.

**A `POST` that might have landed.** If the connection drops after `tk add` sent its request, the task may or may not exist, and repeating the request blindly could add it twice. So `tk` sends an [`Idempotency-Key`](#creating-a-task-safely-idempotency-key) with each new task and the same key on every retry, and the server adds it once. The retry code itself refuses to repeat a `POST` without a key unless the server cannot have acted on it (a `429`, or no connection was ever made). If every attempt fails, `tk add` says that the task may exist: running the command again is a new task with a new key, so check `tk list` first. `GET`, `PATCH` and `DELETE` end the same however often they arrive. For `rm` that needs one more rule: if an answer was lost and the retry gets a `404`, the first attempt worked.

### Rough edges in my own API, found by using it

1. **Search was not in the API. Fixed in the API.** Semantic search worked in the browser at `/tasks/search`, but `/api/v1/tasks/search` was a `404`. Nothing in the docs said so, and I only noticed when `tk search` had nothing to call. No client can work around a missing endpoint, and the handler was already shared with the browser, so the fix was to let the path through and put it behind `tasks:read`, the rate limits and the API's error format.
2. **A key cannot ask who it is. Worked around in the client.** `tk whoami` wants to say "this is your key *Laptop*", but no endpoint describes the calling key. The closest is `/api/v1/usage`, which lists *all* the account's keys, so `tk` picks the one with the same last four characters, and names none if two match. It is good enough for a label, and a new endpoint is a promise to keep for as long as `/api/v1` exists, so I would not add one for this alone. It does not stretch further: the client cannot show the key's scopes or expiry. The first feature that needs those is the reason to add `GET /api/v1/key`.

A third one, creating a task being unsafe to retry, could only be fixed on both sides: that is the `Idempotency-Key` above.

### How it is built

[`client.ts`](cli/client.ts) is the typed client library, the only file that knows the base URL, the auth header and the API's shapes. [`retry.ts`](cli/retry.ts) decides when to try again, [`config.ts`](cli/config.ts) keeps the key, and [`main.ts`](cli/main.ts) has the commands. The tests ([`tests/cli.test.ts`](tests/cli.test.ts)) use a real HTTP server on this computer that misbehaves on request, with a fake clock, so a 30-second wait takes no time. A few run against the real API code instead, because a fake server only proves what I already believe about the API: one drives `tk add` into the real rate limiter, and one saves the task but loses the answer, then checks that the retry left one task.

## Share links

A task can be shared read-only with anyone, no account needed. Choose **Share** on a task, send the link, and the person who opens it sees the title, description, status and creation date on a plain page with nothing to edit and no way to reach anything else. **Stop sharing** kills the link at once; otherwise it expires after 7 days.

### What a capability URL is

The link is the credential. `https://…/shared/vJ4TYn9dJfXK…` contains 32 random bytes (43 characters of base64url), and having those characters is the only thing the page checks: no account, no cookie, no password. That makes it a *capability URL*: holding it grants the ability, like a physical key, and anyone who holds it has the same ability. It is how "anyone with the link" works in document and file sharing, and how presigned download URLs work.

It is safe only because it cannot be guessed. 2^256 possible tokens means trying a billion a second would still take longer than the universe has existed to find one by chance, and the rate limit allows each address 10 tries at once, then one a second, anyway.

### Why the token is stored only as a hash

The server stores a SHA-256 hash of the token, never the token, exactly like [API keys](#how-it-is-built-and-why). It matters *more* here than for a password, not less: a URL is a secret with no second factor, so anyone who reads a stored token can open the task directly. With hashes, a leaked database backup, a SQL injection or a curious admin gets strings that open nothing, because the hash cannot be turned back into the URL. A fast hash is enough because the token is random: there is no dictionary of likely tokens to try, unlike passwords, which need slow bcrypt. A test dumps every table after sharing and checks that the raw token appears nowhere.

The price is that the link exists in exactly one place: the answer to **Share**. The server cannot show it again. The browser that made it keeps a copy (in `localStorage`), so **Copy link** works there after a reload; on another device the task shows as shared, with a **New link** button that replaces it. One task has at most one live link, so making a new one revokes the old.

### Expiry and revocation

Both are checked on every request against the database row, so they take effect on the very next request. Expiry is the safety net for links people forget about (7 days by default; `expires_in` chooses from a minute to 30 days). Revocation is for "I sent that to the wrong person". Deleting the task deletes its links too.

A stateless alternative is a signed token: the URL carries the task id and expiry plus an HMAC signature, and the server checks the signature with no database row. That saves a lookup and a table, but loses exactly what the row gives: **revocation**. A signed link is valid until it expires, whatever the owner does, unless the server keeps a list of revoked links, which is a database row again. It would also lose the view counter. For a link that may go to the wrong person, being able to take it back is worth one indexed lookup.

### What the page does, and does not, give away

- Every failure is the same plain `404 Not found`: unknown, malformed, expired, revoked, or a deleted task. The answer never says which, so it cannot be used to check which tokens exist or used to.
- The page shows four fields of one task: no id, no owner, no other tasks. It has no script, form or link, and a Content Security Policy that allows nothing but its own inline style.
- The token opens that page and nothing else. It is not a session or an API key: as a cookie or a bearer token it is a `401`, and every method but `GET` and `HEAD` is a `405`.
- `Cache-Control: no-store`, so no browser, proxy or CDN keeps a copy after the link is revoked. `X-Robots-Tag: noindex` and a robots meta tag, so a search engine that finds a leaked link does not list it.
- It is the one route strangers can reach, so it is rate limited twice: per address first (10 at once, then one a second), then per link (20 at once, then 2 a second), so a link posted somewhere busy cannot be used to hammer the server from many addresses. Both reuse the API's token bucket table.
- The owner sees how often the link was opened, which says whether anyone has.

### The risk I am accepting

**Whoever has the link can open it, and a link travels further than people think.** The person you send it to can forward it, and it then works for whoever they sent it to, with nothing to tell the two apart. Along the way it is written down in places I do not control: browser history and synced tabs, chat apps that fetch the page to show a preview (which also counts as a view), email scanners, and the access logs of every proxy it passes through, including Render's, which record the full URL. My own logs do not: the route is logged as `/shared/:token`, and a test checks that the token never appears. The page sets `Referrer-Policy: no-referrer`, so even if a link is ever added to it, the URL is not passed on to the next site.

That is the trade the feature makes: no account for the viewer, in exchange for "the link is the password". It is limited by what is shared (one task, read-only), by expiry and by revocation. For anything that must reach only one named person, an account is the right tool, not a link.

### The routes

The owner's routes work with the session cookie and with API keys (`tasks:write` to share or stop, `tasks:read` to look), at `/tasks/...` and `/api/v1/tasks/...`.

| Method | Path | Does |
| --- | --- | --- |
| `POST` | `/tasks/{id}/share` | Make a link. Optional body `{"expires_in": seconds}`, from `60` to `2592000` (30 days); 7 days without one. Returns `201` with `url`, shown only this once, `expires_at` and `views`. Revokes the task's previous link. |
| `GET` | `/tasks/{id}/share` | The live link's `created_at`, `expires_at`, `views` and `last_viewed_at`, never the URL. `404` with code `not_shared` if there is none. |
| `DELETE` | `/tasks/{id}/share` | Revoke the link. `204`, also when there was none. |
| `GET` | `/tasks/shares` | Your live links, one per shared task. |
| `GET` | `/shared/{token}` | The read-only page, for anyone. `/shared/{token}.json` returns the same fields as JSON. |

Another person's task is a `404`, the same as a task that does not exist. Links use `PUBLIC_URL` as their address when it is set, and the request's address otherwise.

## Export and import

**Your data** under New task has two buttons. **Export tasks** downloads every task as one JSON file. **Import tasks…** reads such a file, shows what it would do ("3 tasks in this file, 2 already exist"), and writes nothing until you press **Import**. An import lands completely or not at all.

### The file

```json
{
  "version": 1,
  "exported_at": "2026-12-21T10:00:00.000Z",
  "next_after_id": null,
  "tasks": [
    {"id": 4, "title": "Call the plumber", "description": "About the sink", "status": "todo",
     "created_at": "2026-12-01T10:00:00.000Z", "remind_at": "2027-01-05T09:00:00.000Z"},
    {"id": 7, "title": "Buy milk", "description": null, "status": "done",
     "created_at": "2026-12-02T08:30:00.000Z", "remind_at": null, "source": "smart_add"}
  ]
}
```

**Why `version`.** The file will outlive this code. Someone exports today and imports in a year, after the format has changed: a field renamed, a new status, tags. Without a version the importer would have to guess what an old file means from its shape, and guessing wrong silently corrupts data. With it, the importer knows exactly which rules wrote the file: version 1 is read as version 1, a future version 2 file is read as version 2, and an old version 1 file can still be converted on the way in (a migration). A version this server does not know is refused by name (`unsupported_version`), never half-understood. For the same reason the format is strict: a field version 1 does not have, such as `user_id` or a typo like `titel`, is an error, not something quietly ignored.

### Validation at the boundary

Everything in the file is untrusted, even when it says it came from here. It is checked with zod before anything touches the database: every task, every field, types, statuses, timestamps with a timezone, no null characters, no `created_at` in the future. Past that point the code works with known-good values only.

**All or nothing.** One bad task rejects the whole file. The answer lists every problem (up to 20), each with its index in `tasks` and the field, for example `tasks[3].status: Invalid option`, so the file can be fixed in one go. A half-imported file is the worst outcome: you would have to work out which tasks made it in before trying again.

The inserts then run in **one transaction**, with the dedupe check, the reminder jobs (made by triggers on insert) and the activity event. If anything fails halfway, all of it rolls back. A test makes the database fail on the second batch of inserts, after 200 of 300 tasks went in, and checks that no task, job or event is left.

**The limits of one transaction.** It holds its locks until it commits, and on PostgreSQL every inserted row stays invisible and uncommitted until the end. That is fine for 1,000 short rows (a fraction of a second, inserted 200 per statement), and is a big part of why there is a cap. A 100,000-task import in one transaction would hold locks for a long time, could hit statement timeouts, and would roll back all of it for one late failure. At that size the right design is different: import in chunks, each its own transaction, with a record of how far it got so a retry resumes rather than restarts. All or nothing stops being affordable at some size; the cap keeps this import below it.

### Dedupe: what counts as "the same task"

Importing the same file twice must not double everything. People retry when the network drops, and import the same backup twice. So the import is **idempotent**: a second run adds nothing.

**The rule: a task is identified by its title, description and `created_at`.** Not by the id in the file, and not by status or reminder.

- **Not the id:** the id comes from the database that exported it. In another account, or after a database move, the same number means a different task, or someone else's. The ids in the file are read, so a file stays valid, and then ignored.
- **Not status or reminder:** those change while a task is still the same task. A task exported as todo and later marked done is still the task in the file.
- **`created_at`, not text alone:** two tasks called "Buy milk", created a week apart, are two tasks.
- **Counted, not just matched:** if the file has "Buy milk" twice with the same timestamp, and the account has one, one more is imported. So two genuinely identical tasks are both kept, and importing the file again still adds nothing.

**What it gets wrong:**

- **Edits made after the export.** Export, rename "Call plumber" to "Call the plumber", import the old file: the old title is no longer in the account, so it comes back as an extra task. Import never updates an existing task. It only adds what is missing, by design, so an old file can never overwrite newer work.
- **Status changes are not applied.** A task that is done in the file and todo in the account is "already there", and stays todo.
- **Identical tasks are only told apart by time.** Two different tasks with the same title and description that were created in the same millisecond, in two different accounts, look like one task. Exporting from one and importing into the other imports one, not two. That is rare, but possible with Smart Add, which saves a batch in one transaction, so its tasks share a timestamp on PostgreSQL. Within one file, counting keeps them apart.

A content hash or a random import id stored with each task would avoid some of these, at the cost of a new column. Content plus time needs nothing stored, and works for files exported before this feature existed.

**Two imports at once.** Both would check "is it there?", both would see no, and both would insert. On PostgreSQL the import locks the account's user row first, so the second waits until the first commits, then finds the tasks there. SQLite allows one writer at a time anyway. A test proves the lock matters: another connection inserts the same tasks inside an open transaction while holding the lock. The import waits, then finds them; with the lock removed, the test fails.

### Ids, `created_at` and reminders

- **ids:** always made fresh by this database. A file cannot choose ids, and cannot name an account: tasks go to whoever is signed in (or owns the API key), whatever the file says.
- **`created_at`:** kept from the file, so a restored task keeps its history and sorts where it did. It cannot be in the future (5 minutes of clock skew allowed). It is your own account, so backdating harms only your own sorting.
- **`remind_at` already in the past: dropped.** The task is kept; its reminder is set to none, and the answer counts them (`reminders_dropped`, "1 reminder already in the past will be left off"). The alternatives were worse:
  - Keeping it would schedule a job due in the past. The worker would fire every one of them the moment the import commits: a burst of notifications about deadlines that have gone.
  - Refusing the file would make every old export unimportable, since a backup almost always has some past reminders.

  A future reminder is kept and scheduled as usual.

### The caps

| Cap | Value | Past it |
| --- | --- | --- |
| Upload size | 1 MB | `413 file_too_large`; nothing past the limit is kept |
| Tasks per import | 1,000 | `413 too_many_tasks` |
| Tasks per export file | 1,000, and under 1 MB | The file stops; `next_after_id` says where the next starts |

**The export cap matches the import cap on purpose:** every file this server exports can be imported again as it is. A file that stops early sets `next_after_id`, and `GET /tasks/export?after_id=N` continues from there. The page offers **Export the next file**. An account small enough for one file gets `null`. A file also stops before 1 MB, in case its tasks have long descriptions.

**Why Content-Length is not a size limit.** It is the client's claim about the body, not a measurement. A chunked upload sends no Content-Length at all, and a broken or hostile client can send more than it claimed. So the server uses it only for an early no (a claim over 1 MB is refused before reading anything). The real check counts the bytes as they arrive, and stops at the first byte past 1 MB, keeping nothing. A test sends 1.5 MB chunked and never finishes the request: a server that waited for the whole body would hang, and this one answers 413 at once.

**Answering a 413 politely.** Simply closing the connection while the client is still sending makes TCP send a reset, and the client may never read the 413. So the server answers, then reads and throws away whatever still arrives (a "lingering close", as nginx calls it), and hangs up after 5 seconds.

### The routes

Both work with the session cookie and with API keys: export needs `tasks:read`, import `tasks:write`. They live at `/tasks/...` and `/api/v1/tasks/...`.

| Method | Path | Does |
| --- | --- | --- |
| `GET` | `/tasks/export` | Download the file (`Content-Disposition: attachment`). `?after_id=N` for the next file. |
| `POST` | `/tasks/import` | Import a file. `200` with `total`, `existing`, `reminders_dropped` and `imported`. `422` with `index`, `field` and `errors` for a bad task; nothing is written. |
| `POST` | `/tasks/import?dry_run=true` | The same checks and counts, with `to_import` instead of `imported`, and nothing written. The page's preview uses it. |

## Accessibility

The whole app works with a keyboard alone and makes sense to a screen reader: sign in, add, filter, Smart Add, complete, delete, share, export and import, the API keys page, and a shared link. This section is what I found, what changed, and what I left. The raw notes, before any fix, are in [docs/accessibility-audit.md](docs/accessibility-audit.md).

### How I checked

1. **axe-core on every page.** It found **nothing**, on every page, even with every hidden message forced visible.
2. **A keyboard-only walk:** Tab, Shift+Tab, Enter and Escape through every flow, recording where focus landed after each action.
3. **A log of every live region** that changed, which is what a screen reader would read out.
4. **A contrast check of what axe does not measure:** borders, the focus ring, placeholders, disabled text.

Steps 2 to 4 found 11 problems that axe passed. Automated checks catch something like a third of real accessibility problems; the rest needs a person, a keyboard and patience.

### The three worst, before and after

**1. Completing or deleting a task threw you back to the top.**

- **Before:** after **Mark done** or **Delete**, the list was redrawn and focus went to the "Tasks" heading. With 50 tasks, a keyboard user had to Tab back through everything to reach the next one, after every single action.
- **After:** focus stays on the same task when it is still shown. Otherwise it goes to the task that took its place, or the one before it if you removed the last. Only an empty list sends it to the heading. It never falls to the page.
- **API keys:** revoking a key used to drop focus to `<body>`, and now returns it to that key.

**2. Nothing was announced.**

- **Before:** add, complete and delete changed the screen and said nothing. A screen reader user heard "Loading tasks…" and had to go and look.
- **After:** one always-present, empty `aria-live="polite"` region says "Added “Renew passport”.", "Marked “Water the plants” done.", "Deleted …", "Revoked … It no longer works."
- **The quieter bug underneath:** nearly every status and error message *was* a live region, but started `hidden` and appeared at the same moment its text was set. Screen readers often miss a region that appears and changes in one step, because they only watch regions already in the page. Now every one is in the page from the start, empty. An empty one is taken out of the layout with CSS but stays in the accessibility tree.

**3. Text fields had almost invisible edges.**

- **Before:** field borders were `#d7d3e5` on white, **1.46:1**. WCAG 1.4.11 asks 3:1 for anything you need to see to use a control. With low vision, or on a washed-out screen, the fields simply were not there.
- **After:** `#8a85a2`, **3.3:1 to 3.5:1** on every background a field sits on.

### Every colour that changed

| What | Before | After |
| --- | --- | --- |
| Field, select and share link borders | `#d7d3e5`, 1.46:1 | `#8a85a2`, 3.28:1 or more |
| Focus ring | `#8d7aec`, 3.19:1 to 3.43:1 (passing, barely) | `#5139cc` (the brand purple), 6.96:1 or more |

All text already passed AA. The lowest are placeholders at 4.97:1; muted grey text is 5.57:1 or more. The [contrast test](tests/accessibility.test.ts) checks 34 text and background pairs.

### The other fixes

- **A skip link** ("Skip to your tasks", "Skip to your keys") is the first thing Tab reaches. Reaching the first task took 15 Tab presses; now it is Tab, Enter and 6 more.
- **Landmarks:** the page header was inside `<main>`, so "main content" started with the banner. Now it sits outside.
- **Escape** backs out of "Yes, revoke?" and "Yes, rotate?", and returns focus to the button that asked.
- **Errors moved focus to the field in the task forms, but not everywhere.** "Choose at least one permission" now moves focus to the permissions, with the error linked by `aria-describedby`. So is the name error on the keys page.
- **A done task no longer has a disabled "Mark done"** button: a control that can never work is noise, read out as "dimmed".
- **The hidden file picker** behind "Import tasks…" got a name. The automated label check found that one.

### Motion

The app has no transitions or animations: hover colours change instantly, the done strike-through is static, and the activity feed refresh replaces the list. So `prefers-reduced-motion` has nothing to switch off today. The stylesheet still honours it: under `reduce`, every animation and transition is cut to nothing, and smooth scrolling is off. Anything added later respects it by default. The setting means "movement makes me ill", so it is a promise, not an optimisation.

For Windows high contrast (`forced-colors`), badges and panels get a real outline, since their background colours are replaced.

### What I deliberately did not fix

**The number of Tab stops in a long list.** Each task has three or four buttons, so 50 tasks are about 175 Tab stops.

The textbook fix is a *roving tabindex*: the list is one Tab stop, and the arrow keys move between tasks and their buttons. I left it.

- **It is a redesign, not a fix.** It changes how the whole list behaves, and needs its own key handling, focus memory and screen reader testing. A half-done one is worse than plain buttons, which every screen reader and switch device already understands.
- **The real pain is mostly gone.** The skip link jumps to the list. Screen reader users can jump task to task by heading, since each title is a heading. And focus no longer resets to the top after each action, which was the part that made long lists unusable.
- **It is the next thing to do** if lists get long, together with keyboard shortcuts for complete and delete.

I also left disabled buttons at 2.58:1. WCAG exempts disabled controls, and they are disabled only for the moment a request is running.

### What runs automatically

`tests/accessibility.test.ts`, part of `npm test`:

- **axe-core in jsdom** on every page, signed in and out, with tasks rendered into the list the way the app draws them, plus the shared page. jsdom has no layout, so axe's contrast rule is off there.
- **A real-label check.** axe accepts a placeholder as a field's name, which is exactly what this day says not to rely on. So the test also checks that every field has a `<label>` or an explicit name.
- **Live regions:** none starts hidden with text still to come. The announcer exists, and the skip link comes first and has a target that can take focus.
- **Contrast:** the 34 pairs, computed with the WCAG formula. Each colour must still be in the stylesheet, so a colour change has to update the table.

I checked that each part can fail: removing a label, restoring the old border colour and hiding a live region each turn the test red.

**Not automated:** where focus goes after an action, and what is announced. The test suite has no browser that runs the page's scripts, so those were checked by hand in Chromium (above). I also have not tested with a real screen reader such as NVDA. The live region and focus behaviour follow the patterns screen readers support, but "should be read" is not "heard it read".

### Semantic HTML first, ARIA second

Almost all of this is plain HTML doing its job:

- `<button>` for buttons, `<label for>` for fields, `<ul>` and `<li>` for the list, `<h3>` for each task title;
- `<main>`, `<header>` and `role="search"` for the landmarks;
- `<fieldset>` and `<legend>` for the permission checkboxes.

ARIA is only where HTML has no word for it:

- `aria-live` and `role="status"`/`"alert"` for announcements;
- `aria-pressed` for the filter toggle buttons;
- `aria-describedby` to tie an error to its field;
- `aria-label` where a button's visible text ("Delete") needs its task ("Delete: Book the dentist").

The first rule of ARIA is not to use it when an element already means the right thing, because ARIA only changes what is *said*, not what the element *does*.

**Polite or assertive:** actions are announced politely, after whatever the screen reader is saying, because you just did them and expect them. Errors use `role="alert"`, which is assertive and interrupts, because something you wanted did not happen.

## Scheduling reminders

Send `remind_at` in `POST /tasks` or `PATCH /tasks/{id}` to schedule a reminder. Use an ISO date and time with a timezone, such as `2030-01-02T09:00:00+05:30`. The API returns the time in UTC. Send `{"remind_at":null}` to clear the reminder. An omitted field leaves the schedule alone on an update.

The API is the producer. It saves the task and puts the reminder in the `jobs` table as part of the same database write. The database creates or replaces an active job when the reminder changes and removes the active job when the reminder is cleared.

Run the API and worker in separate terminals. Give both processes the same `TASKS_DB_PATH` or `DATABASE_URL` so they share the queue.

```powershell
npm.cmd run worker
```

The worker checks the queue about once a second when idle. SQLite claims jobs in a `BEGIN IMMEDIATE` transaction. PostgreSQL uses `FOR UPDATE SKIP LOCKED` so another worker can skip a locked row. The worker saves a notification, logs its delivery, and marks the job done. `GET /notifications` shows the signed-in user's notifications. On Ctrl+C (`SIGINT`) or `SIGTERM`, the worker stops claiming jobs, finishes its current job, and closes the database connection.

Deleting a task keeps its delivered notifications as history. A notification’s `task_id` can still refer to the original task after it is deleted.

If delivery commits before a concurrent reschedule or cancellation, a notification for the old reminder time can still appear.

On Render, the Blueprint starts the API and worker as separate Node processes in the same Free web service. Both pause when Render spins down the service after 15 minutes without traffic. Reminders due while it sleeps stay queued in PostgreSQL and can arrive late when the next request wakes the service. [Render Free plan limits](https://render.com/docs/free#free-web-services)

### Retries and dead jobs

A failed delivery records `last_error`, increments `attempts`, and sets the next run time to the current time plus `2^attempts × 5 seconds`. This exponential backoff gives the database time to recover. The four retry delays are 10, 20, 40, and 80 seconds. The fifth failure marks the job `dead`. Those rows stay in `jobs` for inspection and form the dead-letter queue. An unexpected process exit leaves the claim to expire after 60 seconds, so another worker can pick it up.

### Delivery guarantees

A worker can crash after saving a notification and before marking the job `done`, so processing can happen more than once. In [`reminder-queue.ts`](reminder-queue.ts), `deliver` saves the notification and its unique `deliveries.job_id` record in the same transaction. When a worker reclaims the job, it finds that record and skips writing a second notification. We use at-least-once processing with an idempotent database write to get one stored notification per successfully delivered job.

## WebSocket connections

A WebSocket starts as `GET /ws` with headers that ask the server to switch protocols. The browser includes the existing session cookie, and the server checks the session and the browser's origin before accepting. A successful handshake returns `101 Switching Protocols`. Use `ws://` for local HTTP and `wss://` for deployed HTTPS. See the [WebSocket opening handshake specification](https://www.rfc-editor.org/rfc/rfc6455#section-4).

The server groups open connections by account ID. Two tabs signed in to the same account can each have a connection. Every 30 seconds the server sends a ping. If a connection has yet to reply with a pong by the next check, the server drops it and removes it from the registry. The server also removes connections when they close normally.

After a task write commits, the server sends `{ "type": "task_changed", "sequence": 1, "action": "created", "task": ... }` to that account's connections. Updates and deletes use `updated` and `deleted`. Smart Add sends one event per saved task. The browser fetches `GET /tasks` on first load and then applies events to the visible list, including removing cards that move out of the selected status filter. Logging out closes the connections for that session.

Try it with two tabs signed in to the same account. Add a task in the first tab and watch it appear in the second tab without refreshing. Mark it done, then delete it, and check that the second tab follows each change. The browser's Network panel lists `/ws` under **WS** and shows the messages as they arrive.

When the connection drops, the browser waits 1, 2, 4 seconds and keeps doubling the wait up to 30 seconds. On reconnect it fetches the current list again. Events are sent to the connections open at the time, so an offline tab can miss them. A fresh list brings that tab up to date without saving and replaying every event.

Each account's active stream gives every task event the next sequence number. A new connection receives the current number in `task_ready`. If a tab sees event 12 after event 10, it fetches the list again to recover event 11's change. The heartbeat also sends the latest number in `task_sync`, so a tab can detect a missed last event even if there are no more writes. Duplicate or older task events are ignored. The counter lives in memory while an account has connections on this server. A reconnect establishes a new baseline and loads a fresh list even after the counter resets.

With two app instances, a write may go to instance A while a tab's socket is connected to instance B. A only knows about its own connections, just as Day 6's in-memory cache only knows about its own cached lists. Redis Pub/Sub or a message broker can relay each committed change to both instances. Each instance would fan out to its local sockets and invalidate its cached lists for the affected account, or both instances could use a shared cache.

## Task list cache

`GET /tasks` checks the signed-in user's cache before querying the task list in the database. The cache key includes the user ID, status filter, limit, and offset. A list expires 30 seconds after it is loaded. The `X-Cache` header reports `HIT` for a cached result and `MISS` when the result requires a database load. Every request still checks the session.

After a successful task write, the app clears that user's cached lists and marks their in-progress loads invalid. A per-user index makes the work O(k), where k is the number of cached or pending keys for that user. Concurrent reads of the same missing list share one database load. At 256 cached lists, the next insertion evicts the oldest list.

Each app instance has its own cache. With two Render instances, a write handled by one instance can leave the other instance serving an old list. A shared cache such as Redis gives both instances the same per-user keys to read and invalidate. [Cache-aside pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/cache-aside)

## Benchmark `GET /tasks`

```powershell
$env:TASKS_CACHE = '0'
npm.cmd run benchmark
$env:TASKS_CACHE = '1'
npm.cmd run benchmark
Remove-Item Env:TASKS_CACHE
```

The script starts a local tracker, creates a disposable account with 50 tasks, and measures 100 sequential authenticated requests after 10 warm-up requests. It times the full response body. By default it uses in-memory SQLite. Set `BENCHMARK_DATABASE_URL` to a disposable PostgreSQL database to run the same test against PostgreSQL.

Local benchmark with Node.js 24 on Windows and PostgreSQL 17 in Docker. Each mode ran five times per database, alternating the order within each pair. The table reports the median of the five results for each percentile. All 100 measured requests per run were hits with the cache on and misses with it off. These timings cover the local API and database and exclude the public network.

| Database | Cache | p50 | p95 |
| --- | --- | ---: | ---: |
| In-memory SQLite | Off | 0.54 ms | 0.80 ms |
| In-memory SQLite | On | 0.43 ms | 0.70 ms |
| PostgreSQL | Off | 1.83 ms | 2.38 ms |
| PostgreSQL | On | 1.14 ms | 1.68 ms |

### Concurrent cold-cache benchmark

```powershell
$env:TASKS_CACHE = '0'
npm.cmd run benchmark -- --burst
$env:TASKS_CACHE = '1'
npm.cmd run benchmark -- --burst
Remove-Item Env:TASKS_CACHE
```

This mode sends 50 authenticated reads of the same list together with no warm-up reads. It holds the first task-list query until all 50 session checks have finished so the requests overlap on a cold cache. The script counts database queries for task lists and sessions separately.

| Cache | Task-list queries | Session queries |
| --- | ---: | ---: |
| Off | 50 | 50 |
| On | 1 | 50 |

SQLite and PostgreSQL both produced these counts. All 50 responses showed `MISS` because the requests arrived before a cached result was ready. With the cache on, the other 49 requests waited for the first task-list query to finish.

### When caching pays off

Caching pays when many requests reuse the same result and fetching it costs meaningful time or database capacity. Frequent writes clear the cached lists, and mostly unique requests yield few hits. In this tracker, caching saved 0.70 ms at p95 in the local PostgreSQL timing run and removed 49 task-list queries in the cold burst. Check hit rate, database query volume, and p95 under real traffic to judge whether a cache is worth maintaining.

## Semantic search

Type in **Search by meaning** above the task list. "fix the sink" finds "Call the plumber" even though they share no words. Each result shows a similarity score. The status filters still work as before.

```powershell
curl.exe --cookie $cookies "$api/tasks/search?q=fix%20the%20sink&limit=5"
```

```json
{ "query": "fix the sink", "not_embedded": 0, "index_failed": 0,
  "results": [{ "id": 1, "title": "Call the plumber", "description": null, "status": "todo", "score": 0.5 }] }
```

`q` is required, up to 500 characters. `limit` is optional, from 1 to 50, and defaults to 10. Results include only the signed-in user's tasks, best match first.

### What an embedding is

An embedding is a list of numbers that stands for the meaning of a piece of text. The model, [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2), read a very large amount of text and learned to place sentences as points in a 384-dimensional space. Sentences used in similar situations land close together. "fix the sink" and "Call the plumber" both appear in conversations about household plumbing problems, so their vectors point in nearly the same direction, while "Buy milk" points elsewhere. The app embeds a task's title plus its description, and compares that vector with the vector of your search text.

### Why cosine similarity

Cosine similarity measures the angle between two vectors and ignores their length. 1 means the same direction, 0 means unrelated, and negative means opposite. For text, the direction carries the meaning, while the length mostly reflects things like sentence length. The model's vectors are normalized to length 1, so the cosine is just the dot product: 384 multiplications and additions per task. The scores are for ranking, not percentages. With this model, about 0.5 is already a strong match.

### How it runs

1. **Saving a task never runs the model.** A database trigger adds an `embed_task` job to the Day 7 `jobs` table whenever a task is created or its title or description changes. A status-only change adds nothing. The same write clears the old vector, because it describes the old text.
2. **The worker embeds it.** `npm run worker` claims `embed_task` jobs, computes the vector locally with [`@xenova/transformers`](https://github.com/xenova/transformers.js), and stores it. If the text changed while the model was running, the stale vector is discarded and the newer job runs. Other errors retry with the same backoff as reminders.
3. **Search embeds only the query, then ranks.** On PostgreSQL the database ranks with pgvector's cosine-distance operator, `ORDER BY embedding <=> $query LIMIT n`, and returns only the top rows. SQLite has no vector type, so the app loads the user's vectors and scores them in JavaScript.

Vectors are stored as JSON text in SQLite and as a `vector(384)` column with [pgvector](https://github.com/pgvector/pgvector) in PostgreSQL (Neon supports the extension). Tasks from before Day 9 get a job when the app starts.

The model, about 23 MB, downloads on first use to `MODEL_CACHE_DIR`, outside the repository. Each process then keeps it in memory. In Docker, the first search took about 3.4 seconds while the model loaded; later searches take a few milliseconds. With the API and worker both running and the model loaded in each, the container used about 350 MB of memory. The API needs the model to embed search text, and the worker needs it to embed tasks, so each process holds its own copy. That leaves little headroom on Render's 512 MB Free plan. Alternatives: let only the worker hold the model and have the API ask it for query vectors over HTTP or a job; call a hosted embeddings API instead of a local model; or move to a larger instance.

### Tasks not in results yet

A task has no vector until the worker processes it, usually within a second or two of saving. Until then it is **left out of search results**. The response's `not_embedded` count says how many of your tasks are waiting. The page shows "N tasks are still being indexed" and checks again a few times. If the worker is not running, new tasks stay out of search until it starts.

A job that fails 5 times for a reason other than the model being down is marked `dead`. Its task is still left out, so it is reported separately: `index_failed` counts tasks whose embedding job died, and the page says "N tasks could not be indexed". The worker runs a reaper about once a minute. It gives each dead `embed_task` job a fresh set of 5 attempts once it has been dead for 15 minutes, unless the task already has a vector or a newer job. It keeps `last_error` for inspection. A task is therefore never permanently unsearchable. A task that keeps failing costs at most 5 attempts every 15 minutes.

### If the model cannot load

Search answers `503` with `Retry-After: 30` and a clear message. Everything else keeps working: signing in, adding tasks, and the task list. The model library is imported only when first needed, so a broken install cannot stop the server from starting. After a failed load, the app waits 30 seconds before trying again, so each search does not wait on a model that is known to be broken. In the worker, a job that hits a model failure waits 30 seconds and keeps its 5 attempts. This was checked on an Alpine image, where the model cannot load: tasks saved and listed normally, and search answered `503` in 29 ms.

### Scaling: brute force is O(n)

Each search compares the query with **every** embedded task the user has, so the work grows linearly with n, the number of tasks. Measured with `npm run benchmark:search`: Node.js 24 on Windows, model call excluded, median of 7. The PostgreSQL column used pgvector 0.8 on PostgreSQL 17 in local Docker, with `BENCHMARK_DATABASE_URL` set.

| Tasks per user | SQLite (rank in JS) | PostgreSQL (rank with `<=>`, no index) |
| ---: | ---: | ---: |
| 100 | 1.8 ms | 1.6 ms |
| 1,000 | 17.6 ms | 2.0 ms |
| 10,000 | 178 ms | 5.5 ms |
| 50,000 | 957 ms | 39 ms |

Both are still O(n) exact scans. SQLite takes about 18 µs per task, mostly spent reading and parsing the JSON vectors into JavaScript rather than doing the math. PostgreSQL compares the vectors in compiled code next to the data and returns only `limit` rows, so the same scan is about 25 times faster at 50,000 tasks. A personal tracker rarely passes a few thousand tasks, so brute force is simple and exact here. It starts to hurt around tens of thousands of vectors per search: past about 100 ms the box feels sluggish, every search reads every vector from the database, and many users searching at once multiply that work. Searching across all users' tasks, with millions of vectors, would make it impossible.

The fix is an **approximate nearest-neighbour (ANN) index**, which pgvector provides inside PostgreSQL. It checks a small, well-chosen part of the data instead of everything, and gives up a little accuracy (recall) for a large gain in speed:

- **HNSW** (`CREATE INDEX ON tasks USING hnsw (embedding vector_cosine_ops)`) builds a layered graph that links each vector to its near neighbours. A search starts at the top layer and greedily walks closer to the query, so it touches roughly log(n) vectors. It gives the best speed and recall trade-off and works on an empty table, but it builds more slowly and uses more memory. `hnsw.ef_search` trades speed for recall.
- **IVFFlat** (`USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100)`) groups vectors into `lists` clusters around centroids. A search scans only the `ivfflat.probes` clusters closest to the query. It builds faster and uses less memory, but it should be built after the data is loaded, because the clusters come from the existing rows, and its recall is usually lower than HNSW's at the same speed.

The search query already uses the `<=>` operator with `ORDER BY ... LIMIT`, which is the shape these indexes speed up, so adding one needs no code change. This app has no index yet: a few thousand tasks per user scan in milliseconds. With a per-user filter, the index can return fewer than `limit` rows for small users, which pgvector's iterative index scans address. [pgvector indexing](https://github.com/pgvector/pgvector#indexing)

## Activity feed

**Recent activity**, under the task list, shows what you did and when: "Created ‘Buy milk’ · 2 minutes ago", "Marked ‘Call the plumber’ done · just now". It refreshes when a task changes, through the same WebSocket as the task list. **Show older** loads more. The events live in MongoDB, a second database next to PostgreSQL or SQLite. They get there through a **transactional outbox**, so no event is lost when MongoDB is down.

### Run it locally

```powershell
docker run -d --rm --name tracker-mongo -p 127.0.0.1:27017:27017 mongo:8
$env:MONGODB_URL = 'mongodb://127.0.0.1:27017/tracker'
npm start          # the API: queues events in the outbox
npm run worker     # in a second terminal: copies them to MongoDB
```

The server's `Task API listening` line says `"activity_feed":"mongodb"` and the worker's `Worker started` line says `"activity_relay":"mongodb"`. Without the worker, events wait in the outbox and the feed does not update. Without `MONGODB_URL` both say `off`, nothing is queued, and `GET /activity` answers `503`; everything else works as before. [`scripts/mongo-demo.ts`](scripts/mongo-demo.ts) shows documents and BSON types in a throwaway database.

```powershell
curl.exe --cookie $cookies "$api/activity?limit=2"
```

```json
{ "events": [
    { "id": "6b1563422135a7be09452a98", "at": "2026-12-06T16:41:21.623Z", "action": "updated",
      "taskId": 7, "task": { "title": "Call the plumber", "description": null, "status": "done" }, "changes": ["status"] },
    { "id": "6b15633a2135a7be09452a97", "at": "2026-12-06T16:39:37.659Z", "action": "created",
      "taskId": 7, "task": { "title": "Call the plumber", "description": null, "status": "todo" } } ],
  "next_before": "1796575177659-6b15633a2135a7be09452a97" }
```

### Why MongoDB for this

PostgreSQL stays the source of truth for accounts, tasks, sessions and jobs. Those rows reference each other, change over time, and must stay consistent. Activity records behave differently:

- **Append-only.** An event is written once and never updated, so there are no multi-row updates to keep consistent.
- **Write-heavy.** Every task write produces one, and they pile up faster than tasks do.
- **Read by one user at a time,** newest first, a page at a time. That is a single index range, never a join.
- **The shape varies by event type.** An update carries `changes`. A Smart Add batch carries arrays of ids and snapshots. Future events, such as "reminder delivered", will carry other fields. A document store takes each shape as it comes, with no `ALTER TABLE` and no sparse columns.
- **Expiry is built in.** A TTL index deletes old events with no cleanup job.

Keeping that write stream in its own database also keeps it off the task database. At scale it could be sharded by `userId` separately. To be fair, at this app's size PostgreSQL alone could hold the feed in a table with a `JSONB` column and a scheduled `DELETE`. MongoDB here is a deliberate choice of the right tool for this data. It is not a necessity, and it costs a second database to run.

"Schema-less" means the database does not check the shape. It buys free evolution: a new event type is just a new document. It costs safety: a typo such as `userid` would be stored silently and never shown. So the schema lives in code. `ActivityInput` in [`activity.ts`](activity.ts) is a TypeScript union that defines each action's fields, and every event is built through `record()`.

### Document shape: embedded vs referenced

```js
{ _id: ObjectId("6b15…0000002a"),  // built from the outbox row: its time, then its id (see below)
  userId: 1,                        // referenced
  action: "updated",                // "created" | "updated" | "deleted" | "smart_add"
  taskId: 7,                        // referenced
  task: { title: "Call the plumber", description: null, status: "done" },  // embedded snapshot
  changes: ["status"],              // only on "updated": the fields the request changed
  at: ISODate("2026-12-06T16:41:21.623Z") }   // a BSON date, used by both indexes
```

A Smart Add batch is one document with `taskIds: [8, 9]` and `tasks: [{…}, {…}]`.

- **Embedded:** the task's title, description, status and reminder at that moment. The feed must still say "Deleted ‘Old idea’" after the row is gone, and "Created ‘Buy milk’" after it was renamed to "Buy oat milk". A reference to the current task would show the new name or nothing. Snapshots are small and never change, which is the classic case for embedding.
- **Referenced:** `userId` and `taskId`. The feed only needs to know whose event it is. Copying the user's email into every event would leave stale copies behind. `taskId` links to the live task when it still exists, without duplicating it.

### Getting events into MongoDB: the transactional outbox

A task lives in PostgreSQL and its event lives in MongoDB. **They cannot share one transaction.** A PostgreSQL transaction covers only PostgreSQL, and a MongoDB transaction covers only MongoDB. Making both commit or both roll back would need a distributed protocol such as two-phase commit, which adds a round trip to every write and lets the task write fail or hang whenever MongoDB does.

The first version wrote to MongoDB right after the task committed, without waiting ("fire-and-forget"). It never showed an event for a write that did not happen, but it could **miss** one: with MongoDB down, or the process stopping between the two writes, the event was gone for good. Now the event takes a detour that cannot lose it:

```
request ──► PostgreSQL transaction ─────────────┐          worker (activity relay)
            1. INSERT/UPDATE/DELETE the task      │   ┌──► claim the oldest waiting row
            2. INSERT the event into               ├───┤   copy it to MongoDB (_id from the row)
               activity_outbox                    │   └──► mark it done, or retry later
            COMMIT: both rows, or neither ────────┘
```

1. **Same transaction.** Every task write also inserts its event into the `activity_outbox` table, inside the same transaction (`addActivityToOutbox` in [`app.ts`](app.ts)). Either both rows commit or neither does: a task change without its event is impossible, and so is an event for a change that rolled back. If the outbox insert fails, the task write fails too and answers `500`; a test drops the table to prove it. The event needs the new task's id, so this uses `withTransaction` ([`database.ts`](database.ts)), which runs queries one after another in one transaction and lets a later query use an earlier one's result. The request never talks to MongoDB, so a MongoDB outage cannot slow it down.
2. **A worker copies it.** The activity relay ([`activity-relay.ts`](activity-relay.ts)) runs in the worker process next to reminders and embeddings. It is the Day 7 job pattern: claim the oldest waiting row with a claim token (`FOR UPDATE SKIP LOCKED` on PostgreSQL, so two workers never take the same row), copy it, mark it done. A failed copy waits 10 s, 20 s, 40 s, 80 s, 160 s, then every 5 minutes. Unlike a reminder it never becomes `dead`: an event is as correct an hour late as on time, and dropping it is the bug the outbox exists to fix. If the worker dies mid-copy, its claim runs out after a minute and the row is taken again.
3. **The copy ignores duplicates.** That retry means **at-least-once** delivery: a worker that copied a row and crashed before marking it done will copy it again. So the MongoDB `_id` is not random but built from the row: an ObjectId's first 4 bytes are the event's time in seconds, and the other 8 hold the outbox id (`outboxDocumentId` in [`activity.ts`](activity.ts)). The same row always gives the same `_id`, MongoDB refuses a second document with it (error 11000), and `record()` treats that as "already there". `_id` is unique from the first document on, so this needs no extra index. The event keeps the time of the task write, not of the copy, so an event copied late still sorts where it belongs.

The outbox has its own table instead of reusing `jobs` because `jobs.task_id` must point at an existing task, and a "deleted" event's task is gone while a Smart Add event covers several. Copied rows are deleted after a day; rows still waiting after 30 days are deleted too, since MongoDB's TTL would expire them on arrival. Outbox ids are only unique within one task database, so two environments must never share one MongoDB database.

**Tested with MongoDB paused** (`docker pause tracker-mongo`, which makes it hang rather than refuse): a task create still answered `201` in 9 ms. The worker logged the copy failing twice and the retry times, and once MongoDB was back it logged `Activity event 5 was already in MongoDB; marking it done`: an earlier, slow insert had landed after all, and the retry was recognised as a duplicate. The event appeared in the feed with its original time. That run also showed why every MongoDB call now has a time limit: a connection that silently stops answering made the insert wait indefinitely, and `GET /activity` took 45 s to fail. The client now closes a silent connection after 10 s (`socketTimeoutMS`), the relay gives up on a copy after 15 s and moves on, and the feed answers `503` after 5 s.

What the outbox costs: one more row per task write in the task database, a worker that must be running for the feed to update, and events arriving about a second after the change instead of at once (the page reloads the feed 1.5 s after a change for that reason). In exchange the feed is complete.

### Cursor pagination, not offset

`GET /activity` returns `next_before`. Pass it back as `?before=` to get the next older page. The cursor is the last event's time plus its `_id` (`1796575177659-6b15…`). The next page is "events older than that", read straight from the index.

Offset pagination (`?offset=20`) breaks on a feed that keeps growing. While you read page 1, three new events push everything down by three, so page 2 would repeat three events you already saw. A deleted event would make you skip one instead. A cursor is anchored to an event, not a position, so new events cannot shift older pages; a test inserts events between pages to check this. It is also faster: offset makes the database walk past every skipped entry, while a cursor jumps to its place in the index. The `_id` breaks ties between events in the same millisecond. `limit` defaults to 20 and is capped at 50.

### Indexes and what the TTL index does

[`ensureActivityIndexes`](activity.ts) runs on start and does nothing if the indexes already exist:

- **`{ userId: 1, at: -1, _id: -1 }`** matches the feed query exactly: one user, newest first, `_id` as tie-breaker. `explain()` shows the query reading this index with no in-memory `SORT` stage, which a test checks.
- **`{ at: 1 }` with `expireAfterSeconds: 2592000`** is the TTL index for 30 days.

The TTL index is an ordinary index on a date field plus an expiry setting. A background thread on the primary, the TTL monitor, wakes up every 60 seconds. It walks the index from the oldest `at` up to "now minus 30 days" and deletes those documents with normal deletes, which replicate to the secondaries like any other write. Because it runs once a minute and yields to other work, a document can outlive its 30 days by a minute or more under load. Expiry is "eventually", not exact. Only documents whose field is a BSON date expire. A document with `at` missing, or stored as a string, would stay forever, which is another reason the shape is fixed in code. A TTL index must be on a single field.

### When a document database is the wrong choice

The tasks themselves. A task belongs to a user, has jobs and notifications that point at it, must be deleted together with them (`ON DELETE CASCADE`), and must be checked by constraints (status values, unique emails). Writes such as "save the task and queue its reminder" must be atomic. Those are relations, constraints and multi-table transactions, which is what a relational database is built for. In MongoDB every one of those rules would move into application code, and a bug there would leave orphaned or inconsistent data. The same goes for money: a ledger where transfers must balance across accounts belongs in a relational database.

### Production: MongoDB Atlas

1. Create a free **M0** cluster at [MongoDB Atlas](https://www.mongodb.com/cloud/atlas/register).
2. Under **Database Access**, add a database user with a generated password.
3. Under **Network Access**, allow `0.0.0.0/0`. Render's Free plan has no fixed outbound IP address, so Atlas cannot list it. The strong password and TLS then protect the database.
4. Choose **Connect → Drivers** and copy the `mongodb+srv://…` string. Add the database name before the `?`, for example `…mongodb.net/tracker?retryWrites=true&w=majority`.
5. In Render, add it as the `MONGODB_URL` secret on the tracker service and redeploy. The log shows `"activity_feed":"mongodb"` from the API and `"activity_relay":"mongodb"` from the worker, and the indexes are created on that first start.

## Load testing

How the public API behaves under load, measured rather than guessed. The load test lives in [`load/api-load.ts`](load/api-load.ts) and every run's numbers are saved in [`load/results/`](load/results/).

**Tool: autocannon**, not k6. It installs with `npm` as a dev dependency (k6 is a separate binary to install), the script is TypeScript like the rest of the repo, and a script can react to responses, so a client can create a task and then update and delete that same one. It runs in one Node process on the same machine as the server, so the script records its own CPU use to show the load generator is not the bottleneck, and it records every response time itself, because autocannon reports p97.5 rather than p95.

**What a client does.** Setup acts like a developer: it signs up a throwaway account, signs in, mints a key with `POST /api/keys`, and creates 20 tasks. Then each client loops through 20 requests: 17 `GET /api/v1/tasks` (85% reads), then creates a task, updates it, and deletes it (15% writes). Deleting what it made keeps the account the same size for the whole run, so a later stage is not slower just because the list grew.

**The rate limiter.** At 10 requests per burst and 1 a second per key, the Day 11 limit would turn any load test into a count of 429s. For local runs, two environment variables raise it: `API_KEY_RATE_LIMIT` and `API_ADDRESS_RATE_LIMIT`, each `"burst,perSecond"`. They raise the numbers but keep the check, so every request still runs the limiter's transaction and locks the key's row, and its cost is part of what is measured. They are never set on Render, where the published limits apply; the run against Render counts its 429s as part of the result instead.

**Run it.** PostgreSQL and MongoDB in Docker, as in [Run the tests](#run-the-tests), and an empty database for the run:

```powershell
docker exec tracker-pgvector psql -U postgres -c "DROP DATABASE IF EXISTS tracker_load" -c "CREATE DATABASE tracker_load"
$env:DATABASE_URL = 'postgres://postgres:localtest@127.0.0.1:55432/tracker_load'
$env:MONGODB_URL = 'mongodb://127.0.0.1:27017/tracker_load'
$env:API_KEY_RATE_LIMIT = '1000000,1000000'
$env:API_ADDRESS_RATE_LIMIT = '1000000,1000000'
$env:PORT = '8130'
npm start
```

Then, in a second terminal:

```powershell
npm run load -- --connections 10 --duration 30 --label baseline
```

`--connections` takes a list (`10,50,100,250`): each value is one stage of `--duration` seconds, after a 5-second warm-up that is not recorded.

**The machine.** Everything runs on one laptop: an Intel Core i7-14700HX (28 threads), Node.js 24, PostgreSQL 17 (pgvector) and MongoDB 8 in Docker Desktop. The load generator, the API and the databases share it. The worker is not running, so the numbers are the API's alone.

### Baseline: 10 clients, 30 seconds

Three back-to-back runs, to show how much the numbers move between runs ([`baseline.json`](load/results/baseline.json)):

| Run | Requests/s | p50 | p95 | p99 | Errors |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 652 | 15.0 ms | 20.1 ms | 22.7 ms | 0% |
| 2 | 650 | 15.0 ms | 20.2 ms | 22.6 ms | 0% |
| 3 | 629 | 15.4 ms | 21.0 ms | 24.3 ms | 0% |

About 19,500 requests per run, none failed, and the load generator used about 5% of one CPU core. Runs vary by about 3%, so smaller differences later mean nothing.

One thing stands out already. A 5-client trial run did 652 requests a second at a p50 of 7.5 ms. Doubling the clients to 10 did not add throughput at all; it doubled the latency. That is Little's law: requests in flight = throughput × time each one takes, so 10 = 650/s × 15 ms. When throughput stays flat and latency grows in step with the number of clients, requests are waiting in a queue somewhere. The ramp below shows where that limit is and what it costs at higher load.

### Ramp: 1 to 250 clients, 30 seconds each

The required stages are 10, 50, 100 and 250 clients; 1 and 5 are added because the baseline hinted that the limit sits below 10. Fresh database, stages in this order, 5-second warm-up ([`ramp-before.json`](load/results/ramp-before.json)):

| Clients | Requests/s | p50 | p95 | p99 | Errors |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 190 | 5.0 ms | 6.9 ms | 7.5 ms | 0% |
| 5 | 633 | 7.5 ms | 10.6 ms | 16.4 ms | 0% |
| 10 | 660 | 14.8 ms | 19.8 ms | 22.2 ms | 0% |
| 50 | 567 | 86.2 ms | 106.1 ms | 126.7 ms | 0% |
| 100 | 393 | 251.4 ms | 324.4 ms | 354.4 ms | 0% |
| 250 | 340 | 735.6 ms | 950.0 ms | 1,071.3 ms | 0% |

**The knee is between 5 and 10 clients, at about 650 requests a second.** From 1 to 5 clients, throughput grows 3.3× while p99 grows 2.2×: more clients means more work done. From 5 to 10, throughput grows 4% while p99 grows 35%. From there on p99 only climbs (×5.7, ×2.8, ×3.0) while throughput does not grow at all.

**Past the knee, throughput falls.** A plain queue would keep throughput flat at its limit and only make each request wait longer. Here 250 clients get half the work done that 10 clients do. Extra clients are not just waiting their turn: they get in each other's way, which points at contention for something shared (a lock, a row, a connection), not at a slow query or a busy CPU. Nothing failed outright; the API stays correct and just gets slow, which at 250 clients means a p99 over one second.

**Checking that order is not the cause.** Bigger stages ran later, so a server that slows down over time would look the same. The same stages in reverse order, on a fresh database ([`ramp-before-reversed.json`](load/results/ramp-before-reversed.json)):

| Clients | Requests/s | p50 | p95 | p99 | Errors |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 250 | 308 | 781.5 ms | 1,052.2 ms | 1,318.7 ms | 0% |
| 100 | 326 | 309.1 ms | 365.1 ms | 408.9 ms | 0% |
| 50 | 432 | 116.6 ms | 134.8 ms | 148.1 ms | 0% |
| 10 | 451 | 21.6 ms | 28.2 ms | 32.3 ms | 0% |
| 1 | 168 | 5.6 ms | 7.2 ms | 8.3 ms | 0% |

Run first, 250 clients are just as slow, so concurrency itself is what hurts. But this run also shows a second effect: 10 clients after the heavy stages did 451 requests a second, against 660 on a fresh database. The server gets slower the more requests it has served. Both effects are leads for finding the bottleneck, below.

### Finding the bottleneck

Measured during a 250-client run, from three sides at once:

- **The app** (`LOAD_DIAGNOSTICS=1`): once a second, the PostgreSQL pool's state, the process's CPU and the event loop's delay.
- **PostgreSQL** ([`load/sample-postgres.ts`](load/sample-postgres.ts)): every 500 ms, what each of the app's connections is doing and, if it is waiting, on what.
- **Time per statement**, from `pg_stat_statements` (the test container runs with `-c shared_preload_libraries=pg_stat_statements`).

What they showed ([`diag-250-postgres.json`](load/results/diag-250-postgres.json)):

| Where | What it showed |
| --- | --- |
| App pool | All 5 connections in use and **245 requests waiting** for one, the whole run. |
| App CPU | 35 to 40% of one core, event loop delay 11 ms. The app is not short of CPU. |
| PostgreSQL connections | Of the 5: **2.9 waiting for a row lock**, 1.4 idle in a transaction (holding a lock while Node prepares the next statement), 0.1 actually running a query. |
| Which locks | The rate limiter's `SELECT … FROM api_keys WHERE id = $1 FOR UPDATE` (2.1 connections) and `SELECT … FROM rate_limit_buckets … FOR UPDATE` (0.7). |
| Time per statement (25 s window) | Those two locking reads: **75 s** of database time. Every other statement together, including all task inserts, updates and deletes and the key lookup: under 1 s. List reads do not appear at all: the task list cache answers them. |

**The bottleneck is the rate limiter's locking transaction, not the pool.** Every request from a key goes through two short transactions that each lock one hot row: the key's row (its token bucket) and the caller's address bucket. Each is a read, a decision in Node, then a write, so the lock is held across several round trips between Node and PostgreSQL. All the load test's requests use one key from one address, so they line up for those two rows one at a time. The waiting requests hold pool connections while they wait, so the pool fills up, and everything else, including reads that need no lock at all, queues behind them. That is also why throughput falls instead of levelling off: with more clients, Node takes longer to come back to a transaction that is holding a lock, so each holder keeps the lock longer.

This is the cost the Day 11 section predicted ("a very busy key becomes a queue"), now measured.

**Checking it is not the pool.** If the pool were the limit, a bigger pool would help. The same 250-client run with the pool raised from 5 to 20 connections ([`diag-250-pool20-postgres.json`](load/results/diag-250-pool20-postgres.json)):

| Pool | Requests/s | p99 | Connections waiting on a row lock |
| ---: | ---: | ---: | ---: |
| 5 | 307 | 1,237 ms | 2.9 of 5 |
| 20 | 406 | 1,144 ms | 17.6 of 20 |

Four times the connections, and p99 barely moves: the extra connections join the same line for the same rows. (The pool went back to 5; that was an experiment, not the fix.)

**The slowdown over time** fits the same picture. In 25 seconds each hot row was rewritten about 7,900 times, leaving hundreds of dead row versions behind on tables with one live row each (`api_keys`: 1 live, 458 dead). PostgreSQL cleans those up in the background, but until it does, each lock and update has more to step over. Fewer, shorter transactions on those rows help with both.

### The fix: take a token in one statement

One change, in one place: how the rate limiter takes a token ([`rate-limit.ts`](rate-limit.ts)). Before, it read the bucket with `SELECT … FOR UPDATE`, did the arithmetic in Node, and wrote the result back, all inside a transaction, so the row stayed locked across several round trips between Node and PostgreSQL. Now the database does the same arithmetic inside one statement:

```sql
UPDATE api_keys
SET bucket_tokens = <tokens refilled for the time passed> - 1, bucket_updated_ms = $now, …
WHERE id = $1 AND <tokens refilled for the time passed> >= 1
RETURNING bucket_tokens
```

A row back means the request may go ahead; no row means the bucket is empty, and a second statement records the refused call and works out `Retry-After`. The row is still locked, so two requests cannot both take the last token (one that had to wait re-checks the `WHERE` against the newest version of the row), but only for one statement instead of a whole transaction. The address bucket uses the same helper as an `INSERT … ON CONFLICT DO UPDATE … WHERE`, which also creates the bucket on an address's first request. The existing test that fires 25 requests at once at a 10-token bucket still lets exactly 10 through, on SQLite and on PostgreSQL.

What it gives up: the usage count is now a separate statement, so a crash between the two could miss counting one request. That is fine for metering.

### Before and after

The same ramp, same stages in the same order, fresh database each time ([`ramp-before.json`](load/results/ramp-before.json), [`ramp-after.json`](load/results/ramp-after.json)):

| Clients | Requests/s | p50 | p95 | p99 | Errors |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 190 → 296 (1.6×) | 5.0 → 3.0 ms | 6.9 → 5.3 ms | 7.5 → 6.9 ms (−8%) | 0% → 0% |
| 5 | 633 → 1,301 (2.1×) | 7.5 → 3.4 ms | 10.6 → 5.8 ms | 16.4 → 7.6 ms (−54%) | 0% → 0% |
| 10 | 660 → 1,372 (2.1×) | 14.8 → 6.8 ms | 19.8 → 10.3 ms | 22.2 → 11.3 ms (−49%) | 0% → 0% |
| 50 | 567 → 1,106 (2.0×) | 86.2 → 43.1 ms | 106 → 57.9 ms | 127 → 62.6 ms (−51%) | 0% → 0% |
| 100 | 393 → 1,048 (2.7×) | 251 → 89.0 ms | 324 → 122 ms | 354 → 129 ms (−64%) | 0% → 0% |
| 250 | 340 → 895 (2.6×) | 736 → 286 ms | 950 → 338 ms | 1,071 → 376 ms (−65%) | 0% → 0% |

![p99 latency against concurrent clients, before and after the fix. Before climbs to 1,071 ms at 250 clients; after reaches 376 ms.](load/p99-by-clients.svg)

The chart is drawn from the saved results by [`load/chart.ts`](load/chart.ts) (`node load/chart.ts`).

Throughput doubles at every load, and p99 roughly halves from 5 clients up, falling by two thirds at 100 and 250. The knee is still between 5 and 10 clients, but it now sits at about 1,350 requests a second instead of 650, and below 250 clients p99 stays under 130 ms.

**What the time goes to now.** The same 250-client diagnostic run after the fix ([`diag-250-after-postgres.json`](load/results/diag-250-after-postgres.json)): in the same 25 seconds PostgreSQL handled three times as many requests (24,250 against 7,941), connections waiting on a row lock fell from 2.9 of 5 to 0.9, and each rate limit statement takes about half a millisecond. The pool is still full with 245 requests waiting, but now for a different reason: each request makes four short trips to the database one after another (address bucket, key lookup, key bucket, usage count), each its own commit, and PostgreSQL sees the connections idle between them for much of the time while Node gets round to the next one. That makes the next fix one to measure rather than guess, as before: fewer round trips per request (the key lookup, bucket and usage count in one statement), and only then a pool sized from that data.

### One gentle run against Render

The deployed app is on Render's free plan, so this is not a load test: 10 clients **sharing 5 requests a second** (`--rate 5`) for 15 seconds, about 75 requests per run, with the real limits (a burst of 10, then 1 a second per key). [`load/render-run.ts`](load/render-run.ts) does it: it asks for a key made on the live site's API keys page (typed at a hidden prompt, or read from `load/render-key.txt`, which git ignores, and never saved), checks it, waits 16 minutes so the service can spin down, then runs once "cold" and once warm right after.

```powershell
node load/render-run.ts
```

| Run | First request | Req/s | p50 | p95 | p99 | Allowed | 429s | Errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| After 16 minutes idle ([`render-cold.json`](load/results/render-cold.json)) | 509 ms | 4.9 | 292 ms | 660 ms | 1,058 ms | 23 | 52 | 0% |
| Right after ([`render-warm.json`](load/results/render-warm.json)) | 309 ms | 4.9 | 122 ms | 217 ms | 301 ms | 18 | 57 | 0% |

**What it shows.**

- **The service did not spin down.** A real cold start on the free plan takes tens of seconds while the instance boots, and the first request took half a second. Something reached the service during the wait, so the "cold" run is really "after 16 minutes without load test traffic". (An earlier attempt was kept awake by the API keys page, which checks usage every 5 seconds; this time the cause is unknown.) A true cold-start number needs a run with no tab of the site open anywhere.
- **The first 15 seconds after idle are still slower**: p50 292 ms against 122 ms warm, and p99 1,058 ms against 301 ms. The likely cause is the database rather than the app: Neon's free plan suspends the database after a few minutes without queries, so the first queries wait for it to resume and the pool's connections are opened again. The data here does not prove that; it would take the server's own timings (`LOAD_DIAGNOSTICS=1`) on Render.
- **429s are most of the traffic, as designed.** About 70% of requests were refused: a burst of 10, then 1 a second for 15 seconds, is about 25 allowed out of 75. None of the 150 requests failed in any other way. One client's task create got through in each run, but its update and delete were refused, so each run left one "Load test task" in the account.
- **Warm latency on Render (122 ms p50) is about 40 times the local 3 ms.** Every request crosses the internet to Render and then to Neon in another network, and the free instance has a fraction of a CPU. Those round trips, not the code, set Render's floor.

## Observability

What the running system says about itself: logs that can be searched by field, an id that ties a user's complaint to the exact request, and (below) metrics and health checks.

### Logs: one JSON object per line

Every process (the API, the worker, and the launcher that runs both on Render) writes its logs through [`log.ts`](log.ts), one JSON object per line on stdout:

```json
{"level":"info","time":"2026-12-15T12:35:55.806Z","message":"request","process":"server","request_id":"demo-123","method":"GET","route":"/tasks/:id","status":401,"duration_ms":0.4}
```

- **Every request gets one line when it ends**: `method`, `route`, `status`, `duration_ms`, and `user_id` and `key_id` once the caller is known. `route` is the route's name (`/tasks/:id`), not the raw path, so lines group by endpoint, and a path that matches no route is `unmatched`, so a bot trying random URLs cannot create endless names. A request whose client hung up first is marked `"aborted": true`.
- **Every other line written while a request is being handled carries the same `request_id`** (and user and key) without being passed around: Node's `AsyncLocalStorage` follows the request through every `await`. An unhandled error's stack, for example, lands next to the request that hit it.
- **The worker logs in the same shape**, with the job's id in fields (`"job_id":41,"task_id":7,"attempts":3,"retry_at":"…"`) instead of inside a sentence, so "everything that happened to job 41" is a filter, not a text search.
- **Secrets never reach a line.** The logger replaces any field named like a credential (`password`, `cookie`, `authorization`, `token`, `api_key`, `session`, `body`) with `"[redacted]"`, and scrubs anything shaped like an API key (`tk_live_…`), a bearer token or a session cookie out of every message and error, stack included. Request bodies are never logged at all. That is done in the logger, not left to each call, so a careless `log.error("…", { request })` still cannot leak.
- **Levels:** `debug`, `info`, `warn`, `error`; `LOG_LEVEL` picks the lowest one written (default `info`, `silent` for none). Under `node --test` the default is `silent`, so request lines do not bury the test report; the tests that check logging collect the lines themselves. Request lines for answers below 500 are `info`, so `LOG_LEVEL=warn` drops them and keeps failures. (The Day 12 load test numbers were measured before request logging existed; at 1,000+ requests a second, a line each is real work, so a load run should say which it used.)

Why JSON lines rather than readable sentences: Render (or any log service) can then filter on `status >= 500` or `request_id = "…"`. The price is that raw logs are harder to read by eye in a terminal.

### Request ids

Every response has an `X-Request-Id` header. If the request brought its own (for example from a proxy or a client that wants to trace its calls), it is reused when it is plain text of at most 128 characters (letters, digits, `.`, `_`, `:`, `-`); anything else is replaced with a new UUID, so a header cannot inject text into logs. Every error body includes it too, in both error formats:

```json
{"error":"Sign in to continue.","request_id":"demo-123"}
{"error":{"type":"authentication_error","code":"invalid_api_key","message":"The API key is not valid."},"request_id":"api-401"}
```

So a person who hits an error can hand over one string, and that string finds their exact request, and every line it caused, in the logs. (`/api/v1` responses also keep Day 11's `Request-Id` header, with the same value.)

### Errors: a clean 500, and a table that remembers

When a route throws something nobody handled, the caller gets a plain answer with no stack and no database text:

```json
{"error":{"type":"api_error","message":"Could not handle request"},"request_id":"boom-1"}
```

and the log gets the whole story under the same id: the error's name, message and stack, the route, the user and key.

Logs alone do not answer "it broke yesterday", though. On Render's free plan the log view is a live stream with a short history, and finding one user's failure in it means scrolling. So errors are also kept in the database, in an `error_events` table ([`error-log.ts`](error-log.ts)):

- **What goes in:** every line logged at `error` that carries an error. That covers an unhandled route error, a dependency that is down (the activity feed, search), a reminder or embedding job that died, and a worker loop that failed. The hook is in the logger, so a new `log.error("…", { error })` anywhere is stored without anyone remembering to. Rows come from lines the logger has already redacted, so the table holds nothing the logs would not.
- **What a row has:** time, process, message, `request_id`, `user_id`, `key_id`, method, route, the error's name, message and stack, and any other fields of the line (`job_id`, `attempts`, …) as JSON.
- **It cannot make an outage worse.** The insert runs after the request, never blocks it, and its own failure is only logged as a warning (warnings are not stored, so it cannot loop). At most 30 rows a minute per process are stored; past that, errors are only logged, and one row says how many were skipped. Without the cap, a bug that fails every request would add one database write per request to a database that may be the thing in trouble.
- **It forgets.** The worker deletes rows older than 30 days, once an hour.

**Looking:** `GET /admin/errors`, newest first, with `since`, `until`, `request_id`, `user_id` and `limit` (1 to 200, default 50). It needs `Authorization: Bearer <ADMIN_TOKEN>`. There are no admin accounts in this app, and one shared secret, compared in constant time, is the smallest thing that keeps stacks private. Without `ADMIN_TOKEN` the endpoint answers 404, as if it did not exist. On Render, the Blueprint has Render generate the token; it is on the service's **Environment** tab.

```powershell
$headers = @{ Authorization = "Bearer $env:ADMIN_TOKEN" }
Invoke-RestMethod "https://abhay1410-task-tracker.onrender.com/admin/errors?since=2026-12-14T00:00:00Z&user_id=2" -Headers $headers
```

**When to stop hand-rolling this and use Sentry** (or a similar service): about now, for anything with real users. This table does the minimum. Sentry would group the same bug into one issue with a count instead of 400 rows, show which release introduced it, alert on a new kind of error, capture browser errors (this captures none from the page), and keep the data off the database it is reporting on. The free tier covers a project this size. What this table has going for it is that it is small enough to read in full and has no third party seeing stacks and user ids. I would switch on the first of: a second person on call, a second service, or browser errors I could not explain.

### Metrics: GET /metrics

[`metrics.ts`](metrics.ts) answers `GET /metrics` in **Prometheus text format**. JSON would be easier to read by eye and to show on a page of my own, but Prometheus text is what Prometheus, Grafana Cloud, Datadog's agent and the OpenTelemetry collector all read with no adapter, and it has a type for each number (counter, gauge, histogram), so a tool knows a counter can be turned into a rate and a histogram into percentiles. A dashboard of my own could still parse it; a JSON format of my own would need an adapter for every tool. With `ADMIN_TOKEN` set (Render), the scraper sends it as a bearer token; without one (your own machine), `/metrics` is open.

```
http_requests_total{method="GET",route="/api/v1/tasks",status="2xx"} 1840
http_request_duration_seconds_bucket{route="/api/v1/tasks",le="0.05"} 1795
tracker_jobs{type="embed_task",status="dead"} 1
tracker_jobs_oldest_due_seconds{type="task_reminder"} 0
tracker_search_index_failed 1
tracker_database_up 1
```

**Counted by the API process as requests happen** (they start at 0 when the process starts, which Prometheus expects of a counter):

| Metric | What it is |
| --- | --- |
| `http_requests_total{method, route, status}` | Requests answered, by route name and status class (`2xx`, `4xx`, `5xx`). |
| `http_request_duration_seconds{route}` | A latency **histogram** per route: how many requests took at most 5, 10, 25, 50, 100, 250, 500 and 1,000 ms, plus `+Inf`, a sum and a count. |
| `tracker_task_list_cache_total{result}` | Task list reads answered by the cache (`hit`) or the database (`miss`). Hit rate = hit / (hit + miss). |
| `tracker_db_pool_connections{state}` | PostgreSQL pool: `max`, `open`, `idle`, and queries `waiting` for a connection (the number Day 12's load test watched). |
| `process_uptime_seconds`, `process_resident_memory_bytes` | Restarts show as uptime going back to 0; memory, against the free plan's 512 MB. |

**Read from the databases when `/metrics` is asked**, the numbers that are specific to this system:

| Metric | What it is |
| --- | --- |
| `tracker_jobs{type, status}` | Reminder and embedding jobs by status. Queue depth is `pending + running + failed`. |
| `tracker_jobs_dead` | Jobs that used up their 5 attempts. Each one is a reminder that was never sent or a task search will never find. |
| `tracker_jobs_oldest_due_seconds{type}` | How long the oldest job that should already have run has been waiting. 0 means the worker is keeping up. A queue can be long and healthy (many reminders next week); a due job waiting 10 minutes is not. |
| `tracker_activity_outbox{status}`, `tracker_activity_outbox_oldest_due_seconds` | The outbox backlog, and how far the activity feed is behind. |
| `tracker_search_tasks_not_embedded`, `tracker_search_index_failed` | Tasks search leaves out: all of them, and those it never will (no vector, no job still trying), the same test as search's own `index_failed`. |
| `tracker_users`, `tracker_tasks`, `tracker_tasks_with_reminder`, `tracker_reminders_delivered`, `tracker_activity_events` | Totals. The activity count is MongoDB's estimate from collection metadata, absent if MongoDB did not answer. |
| `tracker_error_events_24h` | Rows in the error table in the last 24 hours. |
| `tracker_database_up` | 1 if the queries above worked. If the database does not answer within 2 seconds, `/metrics` still answers, with 0 here and the in-process numbers. |

**Why a histogram and not an average.** An average of 40 ms can be every request at 40 ms, or 95% at 10 ms and 5% at 600 ms: the same number, and only one of them has users waiting. A p95 cannot be worked out from an average at all, because the average has thrown away the shape. Buckets keep the shape: "1,795 of 1,840 requests took 50 ms or less" is a fact anyone can check against a target, and a percentile can be estimated from them (`histogram_quantile(0.95, …)` in Prometheus), to within the width of the bucket it falls in. Buckets also add up across instances and time windows, which percentiles do not.

**What it costs.** The in-process counters are a few map updates per request. The database numbers are about ten `COUNT(*)` queries per scrape, reused for 10 seconds, so a scraper asking every second still costs one round of queries every 10 seconds. At this size, counting rows is instant. With millions of tasks, `COUNT(*)` would be the first thing to replace: PostgreSQL's estimate (`pg_class.reltuples`) for the totals, and counters kept up to date by the worker for the queues.

**Each process counts its own requests.** Only the API process answers HTTP, so request numbers are complete. The worker's progress shows through the database numbers (queues, oldest due, outbox), which is also what matters about it: not that it is running, but that work is not piling up.

Useful queries once something scrapes it (Prometheus or Grafana Cloud):

```promql
# p95 latency of the public API over 5 minutes
histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{route=~"/api/v1/.*"}[5m])))
# share of 5xx answers
sum(rate(http_requests_total{status="5xx"}[5m])) / sum(rate(http_requests_total[5m]))
# task list cache hit rate
rate(tracker_task_list_cache_total{result="hit"}[5m]) / ignoring(result) sum(rate(tracker_task_list_cache_total[5m]))
```

### Liveness and readiness: /healthz and /readyz

Two questions, two endpoints, because what an orchestrator does about each answer is different:

| | `GET /healthz`: liveness | `GET /readyz`: readiness |
| --- | --- | --- |
| Asks | Is this process alive and answering HTTP? | Can this instance do its job right now? |
| Checks | Nothing: if the code runs, it answers `200 {"ok":true}`. | The task database (a trivial query), MongoDB when configured (a ping), and whether the worker is keeping up. Each check gets at most 1 second, all at once. |
| When it fails, an orchestrator… | **restarts** the process (Kubernetes' liveness probe). A hung event loop or a crashed process is fixed by a restart. | **stops sending it traffic** until it passes again, and does not restart it (Kubernetes' readiness probe, a load balancer's health check). During a deploy, a new instance only gets traffic once it is ready. |

`/readyz` answers like this ([`readiness.ts`](readiness.ts)):

```json
{"status":"degraded","checks":{
  "database":{"ok":true,"essential":true,"ms":3},
  "worker":{"ok":true,"essential":false,"ms":3,"oldest_due_seconds":0},
  "activity_feed":{"ok":false,"essential":false,"reason":"error","ms":1015}}}
```

- **`ready`, 200:** every check passed.
- **`degraded`, 200:** something non-essential is down. Traffic should still come here, because sending it elsewhere would not help.
- **`not_ready`, 503:** something essential is down.

**What is essential.** Only the task database. Without it no task request can succeed, so another instance (or a "try again" page) is better than this one. MongoDB is not: only the activity feed needs it, and task writes keep working, queuing their events in the outbox. A worker that is behind (a due job or outbox event waiting more than `READY_MAX_JOB_DELAY_SECONDS`, default 300) is not either: taking the API out of rotation would not make the worker catch up. Both are reported, so `/readyz` still says which part is unwell, and the [alerts](#alerting-what-would-wake-someone-up) watch them.

**Why the two must not be swapped:**
- **A database check on the liveness probe** turns a database outage into a restart loop. Every instance fails the check at once, the orchestrator kills them all, they come back, fail again, and are killed again. The app cannot answer anything, not even "we are having trouble", and the database gets a storm of new connections from every restart the moment it recovers.
- **A dumb check on the readiness probe** sends traffic to instances that cannot serve it: during a deploy, before the new instance has reached its database, and during an outage, where every request becomes a 500 instead of the load balancer routing around the broken instance.

Seen on this machine with both databases in Docker, pausing each one in turn:

| What was paused | `/healthz` | `/readyz` |
| --- | --- | --- |
| Nothing | 200 | 200 `ready` |
| MongoDB | 200 | 200 `degraded` (activity_feed failed after 1 s) |
| PostgreSQL | 200 | **503** `not_ready` (database timed out after 1 s) |
| PostgreSQL again unpaused | 200 | 200 `ready` |

**On Render.** Render has one health check path, which it uses both to decide when a new deploy can take traffic and to notice a broken instance. The Blueprint keeps it on `/healthz`. With one free instance there is nowhere else to send traffic, so the useful part of readiness does not exist, and a Neon database waking up from its free-plan pause (a few seconds) should not count as the app being broken. With two or more instances, or on Kubernetes, `/readyz` would be the readiness probe and `/healthz` the liveness probe.

**Nothing is cached, and no error text is shown.** An orchestrator calls these every few seconds, and a cached "ready" is exactly the wrong answer while the database is down. The answer says which check failed and why (`timeout`, `error`, `behind`), never the error's message, which can carry host names.

### What the metrics showed under load

The Day 12 baseline again (10 clients, 30 seconds, local, PostgreSQL and MongoDB in Docker), now with request logging on, then one read of `/metrics` ([`day13-metrics.txt`](load/results/day13-metrics.txt), [`day13-baseline-logging.json`](load/results/day13-baseline-logging.json)):

- **Logging costs nothing measurable here:** 1,410 requests a second with p99 11.3 ms, against 1,372 and 11.3 ms on Day 12 without it. 49,542 log lines, every one valid JSON, and none containing the run's password, API key or session cookie (checked with `grep`).
- **The server's own histogram** for `GET /api/v1/tasks`: 44,589 requests, 44,579 of them (99.98%) within 25 ms, all within 50 ms. The load generator measured a higher p99 (11.3 ms on its side covers the trip through the network stack and its own queueing); the server's buckets only see time inside the app.
- **Cache hit rate:** 39,581 hits and 2,511 misses, 94%.
- **The worker was not running**, and `/metrics` showed it: 7,438 activity events waiting in the outbox, the oldest for 38 seconds, and 32 embedding jobs waiting. At this load, a dead worker grows the outbox by about 200 events a second, while `/healthz` and every API request stay perfectly happy. That is the case the third alert below exists for.

### Alerting: what would wake someone up

Nothing scrapes `/metrics` in production yet, so this is the plan, written so it could be typed into Prometheus or Grafana Cloud as is. (One catch on Render's free plan: a scraper every 15 seconds would keep the service from ever going to sleep. One always-on free instance fits in the free hours, but it is a choice to make knowingly.)

**Three signals that page a human,** because each means users are being failed right now and only a person can fix it:

| # | Signal | Threshold | Why this number |
| --- | --- | --- | --- |
| 1 | **The API is failing:** share of 5xx answers, `sum(rate(http_requests_total{status="5xx"}[5m])) / sum(rate(http_requests_total[5m]))` | above 5% for 5 minutes, and at least 20 requests in that time | 5% is 10 times the SLO's error budget rate (below): the month's budget gone in 3 days. The minimum count stops one failed request out of three at 3 a.m. from paging. For scale: the load run above had 0 errors in 52,000 requests. |
| 2 | **The service cannot serve:** an outside check of `GET /readyz` (or `tracker_database_up == 0`) | `not_ready` or no answer for 3 checks in a row, 1 minute apart | This is the task database being down, or the whole service being down, which no metric from inside can report. It has to be checked from outside, because a dead process exports nothing. Three in a row skips a Neon free database waking up (a few seconds). |
| 3 | **Reminders are not going out:** `tracker_jobs_oldest_due_seconds{type="task_reminder"}` | above 600 (10 minutes) for 5 minutes | The worker polls every second, so a healthy value is 0, and it was 0 in every run here. A reminder is a promise with a time on it. The load run showed a stopped worker is invisible to every other signal: the API stays fast and `/healthz` stays 200, while the outbox grew by about 200 events a second. 10 minutes is late enough to skip a deploy or a restart, early enough that "remind me at 9" has not become "reminded at 10". |

**Deliberately not paged on** (a ticket or the morning dashboard instead):

- **4xx and 429s.** A 401 is a client with a bad key; a 429 is the rate limiter doing its job. In Day 12's run against Render, 70% of requests were 429s, exactly as designed. Paging on them would page on other people's bugs.
- **Any single error, or `tracker_error_events_24h` above 0.** The error table is for the morning, not for 3 a.m. Alert 1 catches the case where errors add up to an outage.
- **Dead jobs and `tracker_search_index_failed`.** Each is one task or reminder that needs a look, so a daily ticket. A rising count is a bug, not an emergency.
- **MongoDB down / `/readyz` degraded.** Only the activity feed is affected, and the outbox keeps waiting events for up to 30 days, so nothing is lost unless it stays down that long. Ticket during working hours. (If it stays down for days, the outbox's age, `tracker_activity_outbox_oldest_due_seconds`, says so.)
- **p99 latency, CPU and memory on their own.** A cold start on the free plan takes tens of seconds and is expected; a slow p99 that users feel shows up in the SLO's burn rate, and paging on CPU pages on a cause instead of a symptom.
- **Cache hit rate.** At 94%, a drop costs database load, not correctness. A dashboard number.

### SLO: one target, with an error budget

**SLO:** in any 30 days, **99.5% of requests to `/api/v1/*` succeed** (any status but 5xx; a 429 counts as success, since the limiter answered as designed) **and 99% are answered within 500 ms**, as the server measures them (`http_request_duration_seconds`, bucket `le="0.5"`).

- **Why 500 ms and not 300 ms.** The warm run against Render in Day 12 had a p99 of 301 ms, measured from a laptop across the internet. A 300 ms target would be failing on day one for reasons (the trip to Render and on to Neon) that no code change fixes. A target that is always red teaches people to ignore it. The server-side times will be lower than that client-side p99, so 500 ms leaves room for a slow query without calling the internet an outage.
- **The error budget** is what is left: 0.5% of requests may fail. As time, it is 3.6 hours of total outage a month; as requests, at 10,000 API requests a day, it is 1,500 failed requests a month.
- **Burn rate alerts** instead of "the SLO is broken": page when the last hour used 2% of the month's budget (14 times the steady rate, alert 1 above is roughly this), and open a ticket when the last 6 hours used 5%.
- **When the budget is spent:** feature work stops and the next changes are about reliability (the cause of the failures, a test that would have caught it, a safer deploy), until the 30-day window has room again. That is the point of a budget: it turns "should we slow down?" from an argument into a number, and it also says when it is fine to take risks: while there is budget left.
- **What it does not see:** a cold start. While Render boots the instance, the request waits at Render's proxy, before this process exists to time it. Only a check from outside (alert 2's probe, timing its own requests) would count those.

### Finding one user's failure in the logs

"Show me every 500 for user 2 in the last hour", answered from a real run: one request was made to fail with a temporary database trigger, then found three ways.

From a log file (locally, `npm start > server.log`), in PowerShell:

```powershell
$since = (Get-Date).ToUniversalTime().AddHours(-1)
Get-Content server.log | ConvertFrom-Json |
  Where-Object { $_.message -eq 'request' -and $_.status -ge 500 -and $_.user_id -eq 2 -and [datetime]$_.time -ge $since } |
  Select-Object time, request_id, method, route, status, duration_ms
```

```
time                request_id                           method route  status duration_ms
15-12-2026 13:01:14 acfde25c-1bb2-4510-99d1-36ac032f806a POST   /tasks    500        4.80
```

Then everything that request wrote, by its id:

```powershell
Get-Content server.log | ConvertFrom-Json | Where-Object { $_.request_id -eq 'acfde25c-1bb2-4510-99d1-36ac032f806a' }
```

which gives the request line and the `Unhandled error in a route` line with the stack (`simulated bug for title boom`). With `jq` the first query is `jq -c 'select(.message=="request" and .status>=500 and .user_id==2)' server.log`. On Render, the log search takes the same fields as text: `"user_id":2` and `"status":500`.

And from the error table, which still has it after the logs have scrolled away:

```powershell
Invoke-RestMethod "$base/admin/errors?user_id=2&since=2026-12-15T12:00:00Z" -Headers @{ Authorization = "Bearer $env:ADMIN_TOKEN" }
```

## Run the tests

Run `npm test` from the project directory. The tests use temporary SQLite databases and simulated model replies. Semantic search tests use a fake, deterministic embedder in [`tests/fake-embedder.ts`](tests/fake-embedder.ts), so they never download the model. It maps words like "sink" and "plumber" to a shared dimension. To also run one test with the real model, set `$env:RUN_MODEL_TESTS = '1'` before `npm test`. Set `TEST_DATABASE_URL` to a disposable PostgreSQL database to also test that an account, its session, and its tasks survive an app restart, and that search ranks inside PostgreSQL with pgvector. The database needs the pgvector extension available, for example the `pgvector/pgvector:pg17` Docker image.

Activity tests run against an in-memory fake store that follows the same rules as MongoDB. The outbox and relay tests run on SQLite, and on PostgreSQL when `TEST_DATABASE_URL` is set; each of those creates its own scratch database ([`tests/scratch-postgres.ts`](tests/scratch-postgres.ts)), because test files run at the same time and share one server. Set `$env:TEST_MONGODB_URL = 'mongodb://127.0.0.1:27017'` to run the same tests against real MongoDB as well, including the index checks. Each test uses its own throwaway database.
