# Personal Task Tracker

A web app and REST API for saving and managing personal tasks. It uses TypeScript, Node.js, and SQLite on the server and plain HTML, CSS, and JavaScript in the browser.

## Run it locally

Use Node.js 24 or newer. From the project directory, run:

```powershell
npm ci
npm start
```

Open [http://127.0.0.1:8000/](http://127.0.0.1:8000/) in your browser. Add a task with a title and an optional description. Use the buttons to mark a task done, delete it, or filter the list by status. The page updates without reloading.

The app creates `tasks.sqlite` on first start and stores your tasks there across restarts.

![Task Tracker with the Smart Add box, manual form, status filters, and tasks marked with an AI badge](docs/task-tracker.png)

## Create an account

`POST /auth/signup` accepts an email and password and returns `201` with the new account's ID, email, and creation time. The server trims and lowercases email addresses. Passwords must have at least eight characters and fit within bcrypt's 72-byte UTF-8 limit. SQLite stores a salted bcrypt hash with cost 12.

```powershell
'{"email":"learner@example.com","password":"learning-only-passphrase"}' | curl.exe -i --json '@-' http://127.0.0.1:8000/auth/signup
```

An email already in use returns `409`. Invalid signup fields return `422`.

## Log in and check your session

`POST /auth/login` checks the password with bcrypt and returns `200` with the signed-in account. The `Set-Cookie` response header contains a random session ID. SQLite records its hash, the account ID, and a 24-hour expiry. The browser sends the cookie back on eligible requests. Use `GET /auth/me` to check which account is signed in and `POST /auth/logout` to revoke the session.

The cookie uses `HttpOnly` to keep it out of browser scripts and `SameSite=Lax` to restrict it on cross-site requests. Set `COOKIE_SECURE=1` when serving the app over HTTPS so the browser sends the cookie only over a secure connection. Leave this setting unset for local HTTP.

Wrong passwords and unknown emails both return `401` with `Invalid email or password.` Login performs a bcrypt comparison in either case so looking up an unknown account does comparable work.

Use the port printed when the server starts. In PowerShell, `-SessionVariable` saves the cookie so `-WebSession` can send it with the next request.

```powershell
$api = 'http://127.0.0.1:8000'
$credentials = '{"email":"learner@example.com","password":"learning-only-passphrase"}'
Invoke-RestMethod -Method Post -Uri "$api/auth/login" -ContentType 'application/json' -Body $credentials -SessionVariable trackerSession
Invoke-RestMethod -Uri "$api/auth/me" -WebSession $trackerSession
```

## Smart Add

Create a Groq API key in the [Groq console](https://console.groq.com/). In the project folder, create a file named `.env` next to `package.json` and add this line with your own key:

```dotenv
GROQ_API_KEY=your_key_here
```

The server reads the key from `process.env.GROQ_API_KEY`. Git ignores `.env`. Restart the server after adding or changing the key.

Enter a sentence such as **Buy milk from the market and call the plumber about the kitchen sink leak** in **Smart Add**, then click **Add with AI**. The tracker asks Groq's GPT-OSS 20B model for up to five tasks in a fixed JSON format. The prompt explains how to divide the sentence into titles and descriptions. Zod checks each suggestion, and the server drops any description that just repeats its title. Tasks saved from a validated Groq suggestion get an **AI** badge.

If the key is missing, the model fails to respond, or the reply is invalid, Smart Add saves your original sentence as a regular task without an AI badge. Older Smart Add tasks also display without a badge because the previous format grouped Groq suggestions and fallbacks together. The server allows up to five seconds for the Groq call.

To inspect a suggestion in PowerShell before saving it, run:

```powershell
'{"text":"Buy milk from the market and call the plumber about the kitchen sink leak"}' | curl.exe -i --json '@-' 'http://127.0.0.1:8000/tasks/parse?multiple=true'
```

The server logs the Groq call time in milliseconds. The parse response also includes it in the `Server-Timing` header, for example `groq;dur=318`.

## Endpoints

| Method | Path | Result |
| --- | --- | --- |
| `GET` | `/` | Open the task tracker web page. |
| `POST` | `/auth/signup` | Create an account. Returns `201` with public account fields. |
| `POST` | `/auth/login` | Sign in. Returns `200` with the account and sets a session cookie. |
| `GET`, `HEAD` | `/auth/me` | Check which account is signed in. Returns `401` without an active session. |
| `POST` | `/auth/logout` | End an active session and clear its cookie. Returns `204`. |
| `POST` | `/tasks` | Create a task. Returns `201` with the new task and its address in `Location`. |
| `POST` | `/tasks/parse` | Send `{text}` and get a suggested `{title, description}`. Add `?multiple=true` to get `{tasks: [...]}`. |
| `GET` | `/tasks` | List tasks in ID order. Returns `200` with an array. |
| `GET` | `/tasks/{id}` | Read one task. Returns `200` with the task. |
| `PUT` | `/tasks/{id}` | Replace the task's editable fields. Returns `200` with the updated task. |
| `PATCH` | `/tasks/{id}` | Update the fields you send. Returns `200` with the updated task. |
| `DELETE` | `/tasks/{id}` | Delete a task. Returns `204` with an empty body. |
| `HEAD` | `/tasks` or `/tasks/{id}` | Get the status and headers for the corresponding `GET` request. |

Creating or replacing a single task requires a non-empty `title`. An omitted `description` becomes `null`, and an omitted `status` becomes `todo`. Status must be `todo`, `in_progress`, or `done`. SQLite assigns `id` and `created_at` when it creates the task.

After a successful parse, the server keeps the validated suggestions for up to five minutes and returns a one-use code in the `Smart-Add-Token` header. Send `{"smartAddToken":"..."}` to `POST /tasks` to save the exact suggestions the server kept. The server assigns `source: "smart_add"` in the saved task response. A single task returns `201` with its address in `Location`. Several tasks are saved together and return `201` with `{tasks: [...]}`.

`PATCH` accepts any combination of `title`, `description`, and `status`, with at least one field required. Omitted fields keep their current values. Send `{"description":null}` to clear a description. Both update methods keep the task's ID and creation time.

A missing task or unknown path returns `404`. Using an unsupported method on a task route returns `405` with an `Allow` header listing the supported methods. Invalid task fields or query values return `422`. Malformed JSON returns `400`. Requests with a body for `POST`, `PUT`, or `PATCH` must use `Content-Type: application/json` and stay within 64 KiB.

## Filter and paginate

`GET /tasks?status=done&limit=2&offset=2` reads finished tasks in ID order, skips the first two matches, and returns up to two more. `limit` is a positive whole number and `offset` starts at zero. All three query options are optional. `GET /tasks` returns the full list.

## Try it with curl in PowerShell

Create a task and look for `201 Created` and a `Location` header. Use the ID from that header in the next commands, where the example uses `1`.

```powershell
'{"title":"Buy milk","description":"Two cartons"}' | curl.exe -i --json '@-' http://127.0.0.1:8000/tasks
curl.exe -i http://127.0.0.1:8000/tasks/1
'{"status":"done"}' | curl.exe -i -X PATCH --json '@-' http://127.0.0.1:8000/tasks/1
curl.exe -i 'http://127.0.0.1:8000/tasks?status=done&limit=2&offset=0'
```

## Run the tests

Run `npm test` from the project directory. The tests use temporary databases and simulated model replies, so a Groq key is optional.
