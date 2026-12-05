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
  element.hidden = !text;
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

function updateTaskButtons(card) {
  for (const button of card.querySelectorAll("button")) {
    const completed = button.dataset.action === "complete" && card.dataset.status === "done";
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
  for (const button of card.querySelectorAll("button")) {
    button.setAttribute("aria-label", `${button.textContent}: ${task.title}`);
  }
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
    const tasks = await requestApi(`/tasks${query}`, { signal: controller.signal });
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

  const { id } = button.closest("li").dataset;
  const deleting = button.dataset.action === "delete";
  const restoreFocus = document.activeElement === button;
  showMessage(actionError);
  setMutating(true);
  try {
    await requestApi(`/tasks/${id}`, deleting ? { method: "DELETE" } : {
      method: "PATCH",
      body: { status: "done" },
    });
    await loadTasks();
  } catch (error) {
    const action = deleting ? "delete task" : "mark task done";
    showMessage(actionError, `Could not ${action}. ${error.message}`);
  } finally {
    setMutating(false);
    if (restoreFocus && document.activeElement === document.body) {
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
connectTaskSocket();
