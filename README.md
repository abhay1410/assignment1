# Personal Task Tracker

A web app and REST API for saving and managing personal tasks. It uses TypeScript, Node.js, and SQLite on the server and plain HTML, CSS, and JavaScript in the browser.

## Run it locally

Use Node.js 24 or newer. From the project directory, run:

```powershell
npm start
```

Open [http://127.0.0.1:8000/](http://127.0.0.1:8000/) in your browser. Add a task with a title and an optional description. Use the buttons to mark a task done, delete it, or filter the list by status. The page updates without reloading.

The app creates `tasks.sqlite` on first start and stores your tasks there across restarts.

![Task Tracker with the new-task form, status filters, and four example tasks](docs/task-tracker.png)

## Endpoints

| Method | Path | Result |
| --- | --- | --- |
| `GET` | `/` | Open the task tracker web page. |
| `POST` | `/tasks` | Create a task. Returns `201` with the new task and its address in `Location`. |
| `GET` | `/tasks` | List tasks in ID order. Returns `200` with an array. |
| `GET` | `/tasks/{id}` | Read one task. Returns `200` with the task. |
| `PUT` | `/tasks/{id}` | Replace the task's editable fields. Returns `200` with the updated task. |
| `PATCH` | `/tasks/{id}` | Update the fields you send. Returns `200` with the updated task. |
| `DELETE` | `/tasks/{id}` | Delete a task. Returns `204` with an empty body. |
| `HEAD` | `/tasks` or `/tasks/{id}` | Get the status and headers for the corresponding `GET` request. |

`POST` and `PUT` require a non-empty `title`. An omitted `description` becomes `null`, and an omitted `status` becomes `todo`. Status must be `todo`, `in_progress`, or `done`. SQLite assigns `id` and `created_at` when it creates the task.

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

Run `npm test` from the project directory. The tests use Node's built-in test runner and create a fresh temporary database for each test.
