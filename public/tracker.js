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
let mutating = false;
let redirectingToLogin = false;

function returnToLogin() {
  if (redirectingToLogin) return;
  redirectingToLogin = true;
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
  for (const button of list.querySelectorAll("button")) {
    const completed = button.dataset.action === "complete" && button.closest("li").dataset.status === "done";
    button.disabled = value || completed;
  }
}

function renderTasks(tasks) {
  const cards = document.createDocumentFragment();
  for (const task of tasks) {
    const card = template.content.firstElementChild.cloneNode(true);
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
    cards.append(card);
  }

  list.replaceChildren(cards);
  setMutating(mutating);
  showMessage(taskCount, String(tasks.length));
  if (tasks.length === 0) {
    showMessage(empty, activeStatus ? "No tasks match this filter." : "No tasks yet. Add one to get started.");
  }
}

async function loadTasks({ clearList = false } = {}) {
  listRequest?.abort();
  const controller = new AbortController();
  listRequest = controller;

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
    if (!controller.signal.aborted && !redirectingToLogin) renderTasks(tasks);
  } catch (error) {
    if (!controller.signal.aborted && !redirectingToLogin) {
      listProblem.hidden = false;
      listError.textContent = `Could not load tasks. ${error.message}`;
    }
  } finally {
    if (listRequest === controller) {
      listRequest = undefined;
      loading.hidden = true;
      list.setAttribute("aria-busy", "false");
    }
  }
}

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
