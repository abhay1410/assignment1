// The API keys page: make a key (shown once), list keys with their usage, revoke one.
// It talks to /api/keys with the session cookie, like the rest of the app.

const form = document.querySelector("#key-form");
const nameInput = document.querySelector("#key-name");
const expirySelect = document.querySelector("#key-expiry");
const createButton = form.querySelector("button[type=submit]");
const formError = document.querySelector("#form-error");
const newKey = document.querySelector("#new-key");
const newKeyValue = document.querySelector("#new-key-value");
const copyButton = document.querySelector("#copy-key");
const copyStatus = document.querySelector("#copy-status");
const dismissButton = document.querySelector("#dismiss-key");
const loading = document.querySelector("#loading");
const listError = document.querySelector("#list-error");
const empty = document.querySelector("#empty");
const table = document.querySelector("#key-table");
const rows = document.querySelector("#key-rows");

const scopeLabels = { "tasks:read": "Read", "tasks:write": "Write" };
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function showMessage(element, text = "") {
  element.textContent = text;
  element.hidden = !text;
}

async function requestKeys(path, { method = "GET", body } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      signal: AbortSignal.timeout(10000),
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("Could not reach the server.");
  }
  if (response.status === 401) {
    location.replace("/login");
    throw new Error("Sign in to continue.");
  }
  if (response.status === 204) return;
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error ?? `The server returned HTTP ${response.status}.`);
  return result;
}

function timeAgo(iso) {
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return dateFormat.format(new Date(iso));
}

function keyStatus(key) {
  if (key.revoked_at) return { label: "Revoked", tone: "revoked" };
  if (key.expires_at && Date.parse(key.expires_at) <= Date.now()) return { label: "Expired", tone: "revoked" };
  return { label: key.expires_at ? `Expires ${dateFormat.format(new Date(key.expires_at))}` : "Never expires", tone: "active" };
}

function cell(row, content, className) {
  const td = document.createElement("td");
  if (className) td.className = className;
  if (content instanceof Node) td.append(content); else td.textContent = content;
  row.append(td);
  return td;
}

function renderKey(key) {
  const row = document.createElement("tr");
  const status = keyStatus(key);
  row.dataset.state = status.tone;

  const name = document.createElement("div");
  const strong = document.createElement("strong");
  strong.textContent = key.name;
  const hint = document.createElement("code");
  hint.className = "key-hint";
  hint.textContent = `tk_live_…${key.key_hint}`; // only the last 4 characters: the key itself is never sent back
  name.append(strong, hint);
  cell(row, name);

  const scopes = document.createElement("div");
  scopes.className = "task-labels";
  for (const scope of key.scopes) {
    const badge = document.createElement("span");
    badge.className = "status-label";
    badge.title = scope;
    badge.textContent = scopeLabels[scope] ?? scope;
    scopes.append(badge);
  }
  cell(row, scopes);

  const created = document.createElement("time");
  created.dateTime = key.created_at;
  created.textContent = dateFormat.format(new Date(key.created_at));
  cell(row, created);

  if (key.last_used_at) {
    const used = document.createElement("time");
    used.dateTime = key.last_used_at;
    used.title = dateTimeFormat.format(new Date(key.last_used_at));
    used.textContent = timeAgo(key.last_used_at);
    cell(row, used);
  } else {
    cell(row, "Never", "muted");
  }
  cell(row, key.request_count.toLocaleString(), "number");

  const actions = document.createElement("div");
  actions.className = "key-actions";
  const badge = document.createElement("span");
  badge.className = `key-status ${status.tone}`;
  badge.textContent = status.label;
  actions.append(badge);
  if (!key.revoked_at) actions.append(revokeControls(key, badge));
  cell(row, actions);
  return row;
}

function button(text, className, label) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.textContent = text;
  if (label) element.setAttribute("aria-label", label);
  return element;
}

/** "Revoke", then an inline "Yes, revoke / Cancel": revoking cannot be undone, so it takes two clicks. */
function revokeControls(key, badge) {
  const box = document.createElement("div");
  box.className = "key-actions";
  const revoke = button("Revoke", "text-button delete-button", `Revoke ${key.name}`);
  const confirmButton = button("Yes, revoke", "text-button danger-button", `Yes, revoke ${key.name}`);
  const cancel = button("Cancel", "text-button");
  const showConfirm = (asking) => {
    revoke.hidden = asking;
    confirmButton.hidden = !asking;
    cancel.hidden = !asking;
    badge.textContent = asking ? "Anything using it stops at once." : keyStatus(key).label;
    (asking ? cancel : revoke).focus();
  };
  confirmButton.hidden = cancel.hidden = true;
  revoke.addEventListener("click", () => showConfirm(true));
  cancel.addEventListener("click", () => showConfirm(false));
  confirmButton.addEventListener("click", () => revokeKey(key, confirmButton));
  box.append(revoke, confirmButton, cancel);
  return box;
}

async function loadKeys() {
  try {
    const keys = await requestKeys("/api/keys");
    showMessage(listError);
    rows.replaceChildren(...keys.map(renderKey));
    table.hidden = keys.length === 0;
    empty.hidden = keys.length > 0;
  } catch (error) {
    showMessage(listError, `Could not load your keys. ${error.message}`);
  } finally {
    loading.hidden = true;
  }
}

async function revokeKey(key, button) {
  button.disabled = true;
  try {
    await requestKeys(`/api/keys/${key.id}`, { method: "DELETE" });
    await loadKeys();
  } catch (error) {
    showMessage(listError, `Could not revoke the key. ${error.message}`);
    button.disabled = false;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = nameInput.value.trim();
  const scopes = [...form.querySelectorAll("input[name=scope]:checked")].map((input) => input.value);
  nameInput.removeAttribute("aria-invalid");
  if (!name) {
    nameInput.setAttribute("aria-invalid", "true");
    nameInput.focus();
    return showMessage(formError, "Give the key a name.");
  }
  if (scopes.length === 0) return showMessage(formError, "Choose at least one permission.");

  const days = Number(expirySelect.value);
  const expires_at = days ? new Date(Date.now() + days * 86_400_000).toISOString() : null;
  createButton.disabled = true;
  showMessage(formError);
  try {
    const created = await requestKeys("/api/keys", { method: "POST", body: { name, scopes, expires_at } });
    form.reset();
    form.hidden = true;
    newKeyValue.value = created.key;
    copyStatus.textContent = "";
    newKey.hidden = false;
    newKeyValue.focus();
    newKeyValue.select();
    await loadKeys();
  } catch (error) {
    showMessage(formError, error.message);
  } finally {
    createButton.disabled = false;
  }
});

copyButton.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(newKeyValue.value);
    copyStatus.textContent = "Copied to the clipboard.";
  } catch {
    newKeyValue.select();
    copyStatus.textContent = "Select the key and copy it yourself (Ctrl+C).";
  }
});

dismissButton.addEventListener("click", () => {
  // Forget the key in the page too: from here on it exists only where the user pasted it.
  newKeyValue.value = "";
  newKey.hidden = true;
  form.hidden = false;
  nameInput.focus();
});

loadKeys();
