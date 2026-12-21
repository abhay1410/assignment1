const statusLabels = {
  todo: "Todo",
  in_progress: "In progress",
  done: "Done",
};

const form = document.querySelector("#task-form");
const titleInput = document.querySelector("#title");
const descriptionInput = document.querySelector("#description");
const addButton = form.querySelector("button[type=submit]");
const formError = document.querySelector("#form-error");
const smartForm = document.querySelector("#smart-add-form");
const smartInput = document.querySelector("#smart-add-text");
const smartButton = smartForm.querySelector("button[type=submit]");
const smartStatus = document.querySelector("#smart-add-status");
const smartError = document.querySelector("#smart-add-error");
const filters = document.querySelector("#filters");
const tasksHeading = document.querySelector("#tasks-heading");
const list = document.querySelector("#task-list");
const taskCount = document.querySelector("#task-count");
const template = document.querySelector("#task-template");
const loading = document.querySelector("#loading");
const empty = document.querySelector("#empty");
const listProblem = document.querySelector("#list-problem");
const listError = document.querySelector("#list-error");
const actionError = document.querySelector("#action-error");
const actionStatus = document.querySelector("#action-status");
const accountEmail = document.querySelector("#account-email");
const accountError = document.querySelector("#account-error");
const signOutButton = document.querySelector("#sign-out");

let activeStatus = "";
let listRequest;
let requiredListRevision = 0;
let loadedListRevision = 0;
let mutating = false;
let redirectingToLogin = false;
let taskSocket;
let reconnectTimer;
let reconnectDelay = 1000;

// ---- Share links -------------------------------------------------------------
// The server keeps only a hash of each link's token, so the link itself exists in exactly one
// place: the answer to "share". This browser keeps a copy of the links it made, so Copy works
// after a reload; another browser sees that the task is shared, but not the link.
let shares = new Map(); // task id -> { expires_at, views, ... }, from GET /tasks/shares
const shareLinkStore = "tracker.shareLinks";

function savedShareLinks() {
  try {
    return JSON.parse(localStorage.getItem(shareLinkStore) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

function saveShareLink(taskId, link) {
  const links = savedShareLinks();
  if (link) links[taskId] = link;
  else delete links[taskId];
  localStorage.setItem(shareLinkStore, JSON.stringify(links));
}

/** The saved link, only if it is the one that is live now (the same expiry). */
function shareLinkFor(taskId) {
  const share = shares.get(taskId);
  const saved = savedShareLinks()[taskId];
  return share && saved?.expires_at === share.expires_at ? saved.url : undefined;
}

/** Forget saved links whose share has ended: revoked elsewhere, expired, or the task deleted. */
function pruneShareLinks() {
  const links = savedShareLinks();
  for (const taskId of Object.keys(links)) {
    if (shares.get(Number(taskId))?.expires_at !== links[taskId].expires_at) delete links[taskId];
  }
  localStorage.setItem(shareLinkStore, JSON.stringify(links));
}

const shareDate = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

function renderShare(card, title) {
  const taskId = Number(card.dataset.id);
  const share = shares.get(taskId);
  const panel = card.querySelector(".share-panel");
  card.toggleAttribute("data-shared", Boolean(share));
  card.querySelector(".share-badge").hidden = !share;
  panel.hidden = !share;
  if (!share) return;
  const opened = share.views === 0 ? "not opened yet" : `opened ${share.views} time${share.views === 1 ? "" : "s"}`;
  card.querySelector(".share-state").textContent =
    `Anyone with the link can view this task until ${shareDate.format(new Date(share.expires_at))}. Link ${opened}.`;
  const url = shareLinkFor(taskId);
  card.querySelector(".share-link").hidden = !url;
  card.querySelector(".share-note").hidden = Boolean(url);
  card.querySelector(".share-url").value = url ?? "";
  card.querySelector(".new-link-button").hidden = Boolean(url);
  card.querySelector("[data-action=copy-link]").setAttribute("aria-label", `Copy link: ${title}`);
  card.querySelector("[data-action=stop-sharing]").setAttribute("aria-label", `Stop sharing: ${title}`);
}

async function loadShares(signal) {
  const rows = await requestApi("/tasks/shares", { signal });
  shares = new Map(rows.map((share) => [share.task_id, share]));
  pruneShareLinks();
}

async function copyShareLink(card) {
  const input = card.querySelector(".share-url");
  try {
    await navigator.clipboard.writeText(input.value);
  } catch {
    // No clipboard access (an old browser, or permission refused): select it for Ctrl+C.
    input.select();
    showMessage(actionStatus, "Press Ctrl+C to copy the selected link.");
    return;
  }
  showMessage(actionStatus, "Link copied.");
}

function returnToLogin() {
  if (redirectingToLogin) return;
  redirectingToLogin = true;
  stopTaskSocket();
  list.replaceChildren();
  accountEmail.textContent = "";
  location.replace("/login");
}

async function requestApi(path, { method = "GET", body, signal, returnHeader } = {}) {
  const timeout = AbortSignal.timeout(10000);
  let response;
  try {
    response = await fetch(path, {
      method,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    const message = timeout.aborted
      ? "The server took too long to respond."
      : "Could not reach the server. Check that it is running.";
    throw new Error(message);
  }

  if (response.status === 401) {
    returnToLogin();
    throw new Error("Sign in to continue.");
  }
  if (response.status === 204) return;

  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(result?.error ?? `The server returned HTTP ${response.status}.`);
  }
  if (result === null) throw new Error("The server sent an unreadable response.");
  return returnHeader ? response.headers.get(returnHeader) : result;
}

function showMessage(element, text = "") {
  element.textContent = text;
  // A live region stays in the page, empty when there is nothing to say: a screen reader only
  // hears a change to a region it already knows about, not one that appears with its text.
  element.hidden = element.matches("[role=status], [role=alert]") ? false : !text;
}

const announcer = document.querySelector("#announcer");
/** Says what just happened, for screen readers, without moving focus. */
function announce(text) {
  // Emptied first, so the same sentence twice in a row ("Deleted 'Buy milk'") is read twice.
  announcer.textContent = "";
  setTimeout(() => { announcer.textContent = text; }, 100);
}

/**
 * Where focus goes after a task is changed or removed, so a keyboard user keeps their place:
 * the same task if it is still in the list, else the task that took its place, else the one
 * before it, else the list's heading. Never the page itself.
 */
function focusNearTask(id, index, preferredAction) {
  const cards = [...list.children];
  const card = cards.find((item) => item.dataset.id === id) ?? cards[index] ?? cards[index - 1];
  const usable = card ? [...card.querySelectorAll("button")].filter((button) => !button.disabled && !button.hidden && button.offsetParent !== null) : [];
  (usable.find((button) => button.dataset.action === preferredAction) ?? usable[0] ?? tasksHeading).focus();
}

function selectStatus(status) {
  activeStatus = status;
  for (const button of filters.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.status === status));
  }
}

function setMutating(value) {
  mutating = value;
  addButton.disabled = value;
  smartButton.disabled = value;
  for (const card of list.children) updateTaskButtons(card);
}

// ---- Export and import ----
const exportButton = document.querySelector("#export-button");
const exportNext = document.querySelector("#export-next");
const importButton = document.querySelector("#import-button");
const importFile = document.querySelector("#import-file");
const importPreview = document.querySelector("#import-preview");
const importSummary = document.querySelector("#import-summary");
const importConfirm = document.querySelector("#import-confirm");
const importCancel = document.querySelector("#import-cancel");
const dataStatus = document.querySelector("#data-status");
const dataError = document.querySelector("#data-error");
const maxImportBytes = 1024 * 1024;
const count = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
/** The file's text, kept between the preview and "Import". */
let pendingImport;
let nextExportAfter = null;
let transferring = false;

function setTransferring(value) {
  transferring = value;
  for (const button of [exportButton, exportNext, importButton, importConfirm, importCancel]) button.disabled = value;
}

async function exportTasks(afterId) {
  if (transferring) return;
  setTransferring(true);
  showMessage(dataError);
  showMessage(dataStatus, "Preparing your file…");
  exportNext.hidden = true;
  try {
    const response = await fetch(`/tasks/export${afterId ? `?after_id=${afterId}` : ""}`, { signal: AbortSignal.timeout(30000) });
    if (response.status === 401) return returnToLogin();
    if (!response.ok) throw new Error(`The server returned HTTP ${response.status}.`);
    const text = await response.text();
    const file = JSON.parse(text);
    const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "tasks.json";
    // Hand the text to the browser as a download.
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    nextExportAfter = file.next_after_id;
    showMessage(dataStatus, nextExportAfter
      ? `Saved ${name}, with the first ${count(file.tasks.length, "task")}. A file holds at most 1,000, so the rest go in the next file.`
      : `Saved ${name}, with ${count(file.tasks.length, "task")}.`);
    exportNext.hidden = !nextExportAfter;
  } catch (error) {
    showMessage(dataStatus);
    showMessage(dataError, `Could not export. ${error.name === "TimeoutError" ? "The server took too long." : error.message}`);
  } finally {
    setTransferring(false);
  }
}

/** Sends the file to /tasks/import. A dry run only counts; nothing is written. */
async function sendImport(text, dryRun) {
  let response;
  try {
    response = await fetch(`/tasks/import${dryRun ? "?dry_run=true" : ""}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: text, signal: AbortSignal.timeout(60000),
    });
  } catch {
    throw new Error("Could not reach the server.");
  }
  if (response.status === 401) {
    returnToLogin();
    throw new Error("Sign in to continue.");
  }
  const result = await response.json().catch(() => null);
  if (response.ok && result) return result;
  if (result?.code === "invalid_task") {
    const [first] = result.errors;
    const more = result.errors.length > 1 ? ` (and ${count(result.errors.length - 1, "more problem")})` : "";
    throw new Error(`Task ${first.index + 1} in the file has a bad “${first.field}”: ${first.message}${more}. Nothing was imported.`);
  }
  throw new Error(result?.error ?? `The server returned HTTP ${response.status}.`);
}

function closeImportPreview() {
  pendingImport = undefined;
  importPreview.hidden = true;
}

importButton.addEventListener("click", () => importFile.click());
exportButton.addEventListener("click", () => exportTasks());
exportNext.addEventListener("click", () => exportTasks(nextExportAfter));

importFile.addEventListener("change", async () => {
  const [file] = importFile.files;
  importFile.value = ""; // so choosing the same file again still counts as a change
  if (!file || transferring) return;
  closeImportPreview();
  showMessage(dataStatus);
  showMessage(dataError);
  if (file.size > maxImportBytes) {
    showMessage(dataError, `${file.name} is larger than 1 MB. Export fewer tasks per file.`);
    return;
  }
  setTransferring(true);
  showMessage(dataStatus, `Checking ${file.name}…`);
  try {
    const text = await file.text();
    const preview = await sendImport(text, true);
    pendingImport = text;
    const parts = [`${count(preview.total, "task")} in this file`];
    if (preview.existing) parts.push(`${preview.existing.toLocaleString()} already ${preview.existing === 1 ? "exists" : "exist"}`);
    let summary = parts.join(", ") + ".";
    if (preview.reminders_dropped && preview.to_import) {
      summary += ` ${count(preview.reminders_dropped, "reminder")} already in the past will be left off.`;
    }
    showMessage(dataStatus);
    importSummary.textContent = preview.to_import ? summary : `${summary} Nothing new to import.`;
    importConfirm.hidden = !preview.to_import;
    importConfirm.textContent = `Import ${count(preview.to_import, "task")}`;
    importCancel.textContent = preview.to_import ? "Cancel" : "Close";
    importPreview.hidden = false;
    importSummary.focus();
  } catch (error) {
    showMessage(dataStatus);
    showMessage(dataError, error.message);
  } finally {
    setTransferring(false);
  }
});

importCancel.addEventListener("click", () => {
  closeImportPreview();
  importButton.focus();
});

importConfirm.addEventListener("click", async () => {
  if (!pendingImport || transferring) return;
  setTransferring(true);
  showMessage(dataError);
  let imported = false;
  try {
    const result = await sendImport(pendingImport, false);
    closeImportPreview();
    imported = true;
    const skipped = result.existing ? ` ${result.existing.toLocaleString()} already there ${result.existing === 1 ? "was" : "were"} skipped.` : "";
    showMessage(dataStatus, `Imported ${count(result.imported, "task")}.${skipped}`);
    if (result.imported) {
      if (activeStatus) selectStatus("");
      await loadTasks({ clearList: true });
      scheduleActivityRefresh();
    }
  } catch (error) {
    showMessage(dataError, error.message);
  } finally {
    setTransferring(false);
    // Only now: a disabled button cannot take focus.
    if (imported) importButton.focus();
  }
});

function updateTaskButtons(card) {
  for (const button of card.querySelectorAll("button")) {
    const completed = button.dataset.action === "complete" && card.dataset.status === "done";
    // A done task has no "Mark done" at all: a button that can never work is only noise.
    // (Only this button: others, such as "New link", are shown or hidden elsewhere.)
    if (button.dataset.action === "complete") button.hidden = completed;
    button.disabled = mutating || completed;
  }
}

function renderTaskCard(task, card = template.content.firstElementChild.cloneNode(true)) {
  card.dataset.id = task.id;
  card.dataset.status = task.status;
  card.querySelector(".status-label").textContent = statusLabels[task.status];
  card.querySelector(".ai-badge").hidden = task.source !== "smart_add";
  card.querySelector(".task-title").textContent = task.title;

  const description = card.querySelector(".task-description");
  description.textContent = task.description ?? "";
  description.hidden = !description.textContent;
  for (const button of card.querySelectorAll(".task-actions button, .new-link-button")) {
    button.setAttribute("aria-label", `${button.textContent}: ${task.title}`);
  }
  renderShare(card, task.title);
  updateTaskButtons(card);
  return card;
}

function renderTasks(tasks) {
  const cards = document.createDocumentFragment();
  for (const task of tasks) cards.append(renderTaskCard(task));
  list.replaceChildren(cards);
  updateListSummary();
}

function updateListSummary() {
  const count = list.childElementCount;
  showMessage(taskCount, String(count));
  const emptyMessage = activeStatus ? "No tasks match this filter." : "No tasks yet. Add one to get started.";
  showMessage(empty, count === 0 ? emptyMessage : "");
}

function applyTaskChange({ action, task }) {
  const card = list.querySelector(`[data-id="${task.id}"]`);
  if (action === "deleted" || (activeStatus && task.status !== activeStatus)) {
    card?.remove();
  } else if (card) {
    renderTaskCard(task, card);
  } else {
    const nextCard = Array.from(list.children).find((entry) => Number(entry.dataset.id) > task.id);
    list.insertBefore(renderTaskCard(task), nextCard ?? null);
  }
  updateListSummary();
}

async function loadTasks({ clearList = false } = {}) {
  listRequest?.controller.abort();
  const controller = new AbortController();
  const request = { controller, changes: [], revision: requiredListRevision };
  listRequest = request;

  if (clearList) {
    list.replaceChildren();
    showMessage(taskCount);
  }
  showMessage(empty);
  listProblem.hidden = true;
  list.setAttribute("aria-busy", "true");
  loading.hidden = false;

  const query = activeStatus ? `?${new URLSearchParams({ status: activeStatus })}` : "";
  try {
    const [tasks] = await Promise.all([
      requestApi(`/tasks${query}`, { signal: controller.signal }),
      loadShares(controller.signal),
    ]);
    if (!controller.signal.aborted && !redirectingToLogin) {
      renderTasks(tasks);
      // A change can arrive while the HTTP snapshot is on its way.
      for (const change of request.changes) applyTaskChange(change);
      loadedListRevision = request.revision;
    }
  } catch (error) {
    if (!controller.signal.aborted && !redirectingToLogin) {
      listProblem.hidden = false;
      listError.textContent = `Could not load tasks. ${error.message}`;
    }
  } finally {
    if (listRequest === request) {
      listRequest = undefined;
      loading.hidden = true;
      list.setAttribute("aria-busy", "false");
      if (request.revision < requiredListRevision) refreshStaleTaskList();
    }
  }
}

function refreshStaleTaskList() {
  if (!redirectingToLogin && !listRequest && loadedListRevision < requiredListRevision) loadTasks();
}

function connectTaskSocket() {
  reconnectTimer = undefined;
  if (redirectingToLogin || taskSocket) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${location.host}/ws`);
  taskSocket = socket;
  let lastSequence;

  socket.addEventListener("open", () => {
    if (socket !== taskSocket) return;
    reconnectDelay = 1000;
    loadTasks();
  });
  socket.addEventListener("message", ({ data }) => {
    if (socket !== taskSocket) return;
    let change;
    try {
      change = JSON.parse(data);
    } catch {
      return;
    }
    if (!Number.isSafeInteger(change?.sequence) || change.sequence < 0) return;
    const { sequence } = change;
    if (change.type === "task_ready") {
      lastSequence ??= sequence;
      return;
    }
    if (change.type === "task_sync") {
      if (sequence > (lastSequence ?? 0)) requiredListRevision++;
      lastSequence = Math.max(lastSequence ?? 0, sequence);
      refreshStaleTaskList();
      return;
    }
    if (change.type !== "task_changed" || !Number.isSafeInteger(change.task?.id)) return;
    if (!["created", "updated", "deleted"].includes(change.action)) return;
    if (lastSequence !== undefined && sequence <= lastSequence) return;
    if (lastSequence === undefined || sequence !== lastSequence + 1) requiredListRevision++;
    lastSequence = sequence;
    listRequest?.changes.push(change);
    applyTaskChange(change);
    // Tasks changed, so open search results may be out of date: search again after a pause.
    if (searchInput.value.trim()) scheduleSearch();
    scheduleActivityRefresh();
    refreshStaleTaskList();
  });
  socket.addEventListener("close", ({ code }) => {
    if (socket !== taskSocket) return;
    taskSocket = undefined;
    if (code === 1008) {
      returnToLogin();
      return;
    }
    reconnectTimer = setTimeout(connectTaskSocket, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
  });
}

function stopTaskSocket() {
  clearTimeout(reconnectTimer);
  const socket = taskSocket;
  taskSocket = undefined;
  socket?.close();
}

window.addEventListener("pagehide", stopTaskSocket);
window.addEventListener("pageshow", ({ persisted }) => {
  if (persisted) connectTaskSocket();
});

filters.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-status]");
  if (!button || button.dataset.status === activeStatus) return;
  selectStatus(button.dataset.status);
  loadTasks({ clearList: true });
});

document.querySelector("#retry").addEventListener("click", () => loadTasks());

function refreshAfterCreate(task) {
  const switchToAll = Boolean(activeStatus && activeStatus !== task.status);
  if (switchToAll) selectStatus("");
  return loadTasks({ clearList: switchToAll });
}

smartInput.addEventListener("input", () => {
  smartInput.removeAttribute("aria-invalid");
  smartInput.removeAttribute("aria-describedby");
  showMessage(smartStatus);
  showMessage(smartError);
});

smartForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (mutating) return;

  const text = smartInput.value.trim();
  showMessage(smartStatus);
  if (!text || text.length > smartInput.maxLength) {
    smartInput.setAttribute("aria-invalid", "true");
    smartInput.setAttribute("aria-describedby", "smart-add-error");
    showMessage(smartError, text ? "Use 2,000 characters or fewer." : "Enter a sentence to add a task.");
    smartInput.focus();
    return;
  }

  showMessage(smartError);
  showMessage(smartStatus, "Preparing your task…");
  setMutating(true);
  smartInput.readOnly = true;
  try {
    const smartAddToken = await requestApi("/tasks/parse?multiple=true", {
      method: "POST",
      body: { text },
      returnHeader: "Smart-Add-Token",
    }).catch(() => null);
    if (redirectingToLogin) return;
    const body = smartAddToken ? { smartAddToken } : { title: text, description: null };
    const saved = await requestApi("/tasks", { method: "POST", body });
    smartForm.reset();
    const tasks = saved.tasks ?? [saved];
    const addedMessage = tasks.length === 1
      ? "Added a task suggested by Groq."
      : `Added ${tasks.length} tasks suggested by Groq.`;
    // smartStatus is a live region: this sentence is read out.
    showMessage(smartStatus, smartAddToken ? addedMessage : "Saved your original sentence.");
    await refreshAfterCreate(tasks[0]);
  } catch (error) {
    showMessage(smartStatus);
    showMessage(smartError, `Could not add task. ${error.message}`);
  } finally {
    smartInput.readOnly = false;
    setMutating(false);
    if (document.activeElement === document.body) smartInput.focus();
  }
});

titleInput.addEventListener("input", () => {
  if (titleInput.hasAttribute("aria-invalid")) {
    titleInput.removeAttribute("aria-invalid");
    titleInput.removeAttribute("aria-describedby");
    showMessage(formError);
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (mutating) return;

  const title = titleInput.value.trim();
  if (!title) {
    titleInput.setAttribute("aria-invalid", "true");
    titleInput.setAttribute("aria-describedby", "form-error");
    showMessage(formError, "Enter a title for your task.");
    titleInput.focus();
    return;
  }

  showMessage(formError);
  setMutating(true);
  titleInput.readOnly = true;
  descriptionInput.readOnly = true;
  try {
    const task = await requestApi("/tasks", {
      method: "POST",
      body: { title, description: descriptionInput.value.trim() || null },
    });
    form.reset();
    await refreshAfterCreate(task);
    announce(`Added “${task.title}”.`);
    if (document.activeElement === document.body) titleInput.focus();
  } catch (error) {
    showMessage(formError, `Could not add task. ${error.message}`);
  } finally {
    titleInput.readOnly = false;
    descriptionInput.readOnly = false;
    setMutating(false);
  }
});

list.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button || mutating) return;

  const card = button.closest("li");
  const { id } = card.dataset;
  const index = [...list.children].indexOf(card);
  const title = card.querySelector(".task-title").textContent;
  const { action } = button.dataset;
  const restoreFocus = document.activeElement === button;
  showMessage(actionError);
  showMessage(actionStatus);
  if (action === "copy-link") {
    await copyShareLink(card);
    return;
  }
  // Buttons are disabled while busy and cannot take focus until it ends, so focus moves after.
  let focusAfter;
  let refocus = false;
  setMutating(true);
  try {
    if (action === "share") {
      const share = await requestApi(`/tasks/${id}/share`, { method: "POST" });
      saveShareLink(id, { url: share.url, expires_at: share.expires_at });
      shares.set(Number(id), share);
      renderShare(card, card.querySelector(".task-title").textContent);
      showMessage(actionStatus, "Share link ready. Anyone you send it to can view this task, without an account.");
      focusAfter = card.querySelector("[data-action=copy-link]");
      return;
    }
    if (action === "stop-sharing") {
      await requestApi(`/tasks/${id}/share`, { method: "DELETE" });
      saveShareLink(id, null);
      shares.delete(Number(id));
      renderShare(card, card.querySelector(".task-title").textContent);
      showMessage(actionStatus, "Stopped sharing. The link no longer works.");
      focusAfter = card.querySelector(".share-button");
      return;
    }
    const deleting = action === "delete";
    await requestApi(`/tasks/${id}`, deleting ? { method: "DELETE" } : {
      method: "PATCH",
      body: { status: "done" },
    });
    await loadTasks();
    announce(deleting ? `Deleted “${title}”.` : `Marked “${title}” done.`);
    refocus = restoreFocus;
  } catch (error) {
    const verbs = { share: "share task", "stop-sharing": "stop sharing", delete: "delete task", complete: "mark task done" };
    showMessage(actionError, `Could not ${verbs[action]}. ${error.message}`);
  } finally {
    setMutating(false);
    if (focusAfter) {
      focusAfter.focus();
    } else if (refocus) {
      // Only now: buttons are disabled while busy, and a disabled button cannot take focus.
      focusNearTask(id, index, action === "delete" ? "delete" : "complete");
    } else if (restoreFocus && document.activeElement === document.body) {
      (button.isConnected && !button.disabled ? button : tasksHeading).focus();
    }
  }
});

// ---- Semantic search -------------------------------------------------------
// Typing waits for a short pause before asking the server ("debouncing"), so
// "fix the sink" sends one request instead of one per letter.
const searchForm = document.querySelector("#search-form");
const searchInput = document.querySelector("#search-text");
const searchStatus = document.querySelector("#search-status");
const searchError = document.querySelector("#search-error");
const searchResults = document.querySelector("#search-results");
const searchResultTemplate = document.querySelector("#search-result-template");
const searchDelayMs = 300;
const indexingRetryMs = 2000;
let searchTimer;
let searchController;
let indexingRetries = 0;

function renderSearchResult(result) {
  const item = searchResultTemplate.content.firstElementChild.cloneNode(true);
  item.dataset.status = result.status;
  item.querySelector(".status-label").textContent = statusLabels[result.status];
  item.querySelector(".task-title").textContent = result.title;
  const description = item.querySelector(".task-description");
  description.textContent = result.description ?? "";
  description.hidden = !description.textContent;
  // The score is cosine similarity: higher means closer in meaning. It is not a percentage.
  item.querySelector(".match-score").textContent = result.score.toFixed(2);
  item.querySelector(".match-score").title = "Similarity score (cosine). Higher means a closer meaning.";
  item.querySelector(".match-bar span").style.width = `${Math.max(0, Math.min(1, result.score)) * 100}%`;
  return item;
}

function clearSearch() {
  clearTimeout(searchTimer);
  searchController?.abort();
  searchResults.replaceChildren();
  searchResults.hidden = true;
  showMessage(searchStatus);
  showMessage(searchError);
}

async function runSearch() {
  clearTimeout(searchTimer);
  const query = searchInput.value.trim();
  if (!query) {
    clearSearch();
    return;
  }

  searchController?.abort(); // an older, slower answer must not replace a newer one
  const controller = new AbortController();
  searchController = controller;
  showMessage(searchError);
  showMessage(searchStatus, "Searching…");
  try {
    const { results, not_embedded: waiting, index_failed: failed = 0 } = await requestApi(
      `/tasks/search?${new URLSearchParams({ q: query })}`,
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;

    searchResults.replaceChildren(...results.map(renderSearchResult));
    searchResults.hidden = results.length === 0;
    const found = results.length === 0
      ? "No indexed tasks to compare with yet."
      : `${results.length} closest ${results.length === 1 ? "task" : "tasks"}, best match first.`;
    const indexing = waiting - failed;
    const pending = indexing <= 0 ? "" : ` ${indexing} ${indexing === 1 ? "task is" : "tasks are"} still being indexed and not included yet.`;
    const broken = failed === 0 ? "" : ` ${failed} ${failed === 1 ? "task" : "tasks"} could not be indexed, so ${failed === 1 ? "it is" : "they are"} missing from search. The server retries every 15 minutes.`;
    showMessage(searchStatus, found + pending + broken);

    // Tasks that are still being indexed usually finish within seconds: check back a few times.
    if (indexing > 0 && indexingRetries < 5) {
      indexingRetries++;
      searchTimer = setTimeout(runSearch, indexingRetryMs);
    }
  } catch (error) {
    if (controller.signal.aborted || redirectingToLogin) return;
    searchResults.replaceChildren();
    searchResults.hidden = true;
    showMessage(searchStatus);
    // For a 503 the server explains that only search is down; the task list keeps working.
    showMessage(searchError, error.message);
  }
}

function scheduleSearch() {
  clearTimeout(searchTimer);
  indexingRetries = 0;
  if (!searchInput.value.trim()) {
    clearSearch();
    return;
  }
  searchTimer = setTimeout(runSearch, searchDelayMs);
}

searchInput.addEventListener("input", scheduleSearch);
searchForm.addEventListener("submit", (event) => {
  event.preventDefault(); // Enter searches right away instead of reloading the page
  indexingRetries = 0;
  runSearch();
});

// ---- Activity feed -----------------------------------------------------------
// The last few things you did, newest first, from GET /activity (stored in MongoDB).
const activityList = document.querySelector("#activity-list");
const activityStatus = document.querySelector("#activity-status");
const activityMore = document.querySelector("#activity-more");
const activityPageSize = 5;
const relativeTime = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
let activityCursor = null;
let activityController;
let activityRefreshTimer;

/** "just now", "2 min ago", "3 hours ago", "yesterday"… */
function timeAgo(iso, now = Date.now()) {
  const seconds = Math.round((Date.parse(iso) - now) / 1000);
  if (Math.abs(seconds) < 45) return "just now";
  for (const [unit, size] of [["day", 86400], ["hour", 3600], ["minute", 60]]) {
    if (Math.abs(seconds) >= size) return relativeTime.format(Math.round(seconds / size), unit);
  }
  return relativeTime.format(seconds, "second");
}

function quoted(title) {
  return `‘${title}’`;
}

/** Turns one stored event into a sentence. Each action has its own document shape. */
function describeActivity(event) {
  switch (event.action) {
    case "created":
      return `Created ${quoted(event.task.title)}`;
    case "deleted":
      return `Deleted ${quoted(event.task.title)}`;
    case "imported":
      return `Imported ${event.count} ${event.count === 1 ? "task" : "tasks"} from a file`;
    case "smart_add":
      return `Added ${event.tasks.length} ${event.tasks.length === 1 ? "task" : "tasks"} with Smart Add: ${event.tasks.map((task) => quoted(task.title)).join(", ")}`;
    case "updated": {
      const title = quoted(event.task.title);
      if (event.changes.length === 1 && event.changes[0] === "status") {
        if (event.task.status === "done") return `Marked ${title} done`;
        if (event.task.status === "in_progress") return `Started ${title}`;
        return `Moved ${title} back to todo`;
      }
      if (event.changes.length === 1 && event.changes[0] === "remind_at") {
        return event.task.remind_at ? `Set a reminder for ${title}` : `Cleared the reminder for ${title}`;
      }
      return `Edited ${title}`;
    }
    default:
      return "Changed a task"; // an action this page does not know yet
  }
}

function renderActivity(event) {
  const item = document.createElement("li");
  const text = document.createElement("span");
  text.textContent = describeActivity(event);
  const time = document.createElement("time");
  time.dateTime = event.at;
  time.title = new Date(event.at).toLocaleString();
  time.textContent = timeAgo(event.at);
  item.append(text, time);
  return item;
}

async function loadActivity({ older = false } = {}) {
  activityController?.abort();
  const controller = new AbortController();
  activityController = controller;
  const query = new URLSearchParams({ limit: String(activityPageSize) });
  if (older && activityCursor) query.set("before", activityCursor);
  activityMore.disabled = true;
  try {
    const { events, next_before } = await requestApi(`/activity?${query}`, { signal: controller.signal });
    if (controller.signal.aborted) return;
    const items = events.map(renderActivity);
    if (older) activityList.append(...items);
    else activityList.replaceChildren(...items);
    activityCursor = next_before;
    activityMore.hidden = !next_before;
    showMessage(activityStatus, activityList.childElementCount ? "" : "Nothing yet. Your changes to tasks will appear here.");
  } catch (error) {
    if (controller.signal.aborted || redirectingToLogin) return;
    // A 503 means only the feed is down or switched off: the rest of the page keeps working.
    if (!older) activityList.replaceChildren();
    activityMore.hidden = true;
    showMessage(activityStatus, error.message);
  } finally {
    activityMore.disabled = false;
  }
}

/** After a task changes, reload the newest events. The event is written just after the change. */
function scheduleActivityRefresh() {
  clearTimeout(activityRefreshTimer);
  // The worker copies the event to MongoDB within about a second of the change.
  activityRefreshTimer = setTimeout(() => loadActivity(), 1500);
}

activityMore.addEventListener("click", () => loadActivity({ older: true }));
// Keep "2 min ago" accurate without asking the server again.
setInterval(() => {
  for (const time of activityList.querySelectorAll("time")) time.textContent = timeAgo(time.dateTime);
}, 30_000);

signOutButton.addEventListener("click", async () => {
  signOutButton.disabled = true;
  showMessage(accountError);
  try {
    await requestApi("/auth/logout", { method: "POST" });
    returnToLogin();
  } catch (error) {
    if (!redirectingToLogin) {
      showMessage(accountError, `Could not sign out. ${error.message}`);
      signOutButton.disabled = false;
    }
  }
});

requestApi("/auth/me").then((account) => {
  if (!redirectingToLogin) accountEmail.textContent = account.email;
}).catch((error) => {
  if (!redirectingToLogin) {
    accountEmail.textContent = "Account unavailable";
    showMessage(accountError, error.message);
  }
});
loadTasks();
loadActivity();
connectTaskSocket();
