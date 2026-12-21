// The API keys page: make a key (shown once), list keys with their usage, revoke one.
// It talks to /api/keys with the session cookie, like the rest of the app.

const form = document.querySelector("#key-form");
const nameInput = document.querySelector("#key-name");
const expirySelect = document.querySelector("#key-expiry");
const createButton = form.querySelector("button[type=submit]");
const formError = document.querySelector("#form-error");
const newKey = document.querySelector("#new-key");
const newKeyHeading = document.querySelector("#new-key-heading");
const newKeyValue = document.querySelector("#new-key-value");
const copyButton = document.querySelector("#copy-key");
const copyStatus = document.querySelector("#copy-status");
const dismissButton = document.querySelector("#dismiss-key");
const loading = document.querySelector("#loading");
const listError = document.querySelector("#list-error");
const empty = document.querySelector("#empty");
const table = document.querySelector("#key-table");
const rows = document.querySelector("#key-rows");
const scopeChoices = document.querySelector(".scope-choices");

// Fixing the field clears its error.
nameInput.addEventListener("input", () => {
  nameInput.removeAttribute("aria-invalid");
  nameInput.removeAttribute("aria-describedby");
  showMessage(formError);
});
scopeChoices.addEventListener("change", () => {
  scopeChoices.removeAttribute("aria-describedby");
  showMessage(formError);
});

const scopeLabels = { "tasks:read": "Read", "tasks:write": "Write" };
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function showMessage(element, text = "") {
  element.textContent = text;
  // A live region stays in the page, empty when there is nothing to say: a screen reader only
  // hears a change to a region it already knows about, not one that appears with its text.
  element.hidden = element.matches("[role=status], [role=alert]") ? false : !text;
}

const announcer = document.querySelector("#announcer");
function announce(text) {
  announcer.textContent = "";
  setTimeout(() => { announcer.textContent = text; }, 100);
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
  if (key.expires_at && Date.parse(key.expires_at) <= Date.now()) return { label: key.replaced_by ? "Rotated" : "Expired", tone: "revoked" };
  if (key.replaced_by) return { label: `Rotated · works until ${dateTimeFormat.format(new Date(key.expires_at))}`, tone: "retiring" };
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
  row.dataset.keyId = key.id;
  const status = keyStatus(key);
  row.dataset.state = status.tone;

  const name = document.createElement("div");
  const strong = document.createElement("strong");
  strong.textContent = key.name;
  strong.tabIndex = -1; // so focus can return to this key after its buttons are gone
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

  row.dataset.id = key.id;
  showUsage(cell(row, "", "last-used"), cell(row, "", "number requests"), cell(row, "", "remaining"), key);

  const actions = document.createElement("div");
  actions.className = "key-actions";
  const badge = document.createElement("span");
  badge.className = `key-status ${status.tone}`;
  badge.textContent = status.label;
  actions.append(badge);
  actions.append(keyControls(key, badge));
  cell(row, actions);
  return row;
}

/** The columns that change while you watch: last used, requests, and what is left of the rate limit. */
function showUsage(lastUsedCell, requestsCell, remainingCell, key) {
  if (key.last_used_at) {
    const used = document.createElement("time");
    used.dateTime = key.last_used_at;
    used.title = dateTimeFormat.format(new Date(key.last_used_at));
    used.textContent = timeAgo(key.last_used_at);
    lastUsedCell.replaceChildren(used);
    lastUsedCell.classList.remove("muted");
  } else {
    lastUsedCell.textContent = "Never";
    lastUsedCell.classList.add("muted");
  }
  requestsCell.textContent = key.request_count.toLocaleString();

  // A revoked or expired key has no quota worth showing: it cannot make requests at all.
  const { limit, remaining, reset_seconds: reset } = key.rate_limit;
  if (keyStatus(key).tone === "revoked") {
    remainingCell.textContent = "—";
    remainingCell.removeAttribute("title");
    remainingCell.dataset.level = "";
    return;
  }
  remainingCell.textContent = `${remaining} of ${limit}`;
  remainingCell.title = reset === 0
    ? `Full: up to ${limit} requests can be sent at once.`
    : `Requests that can be sent right now. One comes back each second; full again in ${reset} s.`;
  remainingCell.dataset.level = remaining === 0 ? "empty" : remaining < limit / 2 ? "low" : "";
}

/**
 * Keeps the usage columns current while the page is open: the bucket refills every second, so a
 * number from a minute ago would be wrong. Only those cells change, so a half-finished "Yes,
 * revoke?" is not reset under the user's mouse.
 */
async function refreshUsage() {
  if (document.visibilityState !== "visible" || table.hidden) return;
  let keys;
  try {
    keys = await requestKeys("/api/keys");
  } catch {
    return; // the next tick will try again; a full reload shows the error
  }
  for (const key of keys) {
    const row = rows.querySelector(`tr[data-id="${key.id}"]`);
    if (!row) continue; // made in another tab: it appears on the next full load
    showUsage(row.querySelector(".last-used"), row.querySelector(".requests"), row.querySelector(".remaining"), key);
  }
}
setInterval(refreshUsage, 5_000);

function button(text, className, label) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.textContent = text;
  if (label) element.setAttribute("aria-label", label);
  return element;
}

/**
 * The row's buttons. Rotate and Revoke each take two clicks ("Rotate", then "Yes, rotate" or
 * Cancel), because both change what a running program can do: revoking stops the key at once,
 * rotating gives it 24 more hours.
 */
function keyControls(key, badge) {
  const box = document.createElement("div");
  box.className = "key-actions";
  const cancel = button("Cancel", "text-button");
  const actions = [];
  if (!key.revoked_at && !key.replaced_by && keyStatus(key).tone === "active") {
    actions.push({
      start: button("Rotate", "text-button", `Rotate ${key.name}`),
      confirm: button("Yes, rotate", "text-button danger-button", `Yes, rotate ${key.name}`),
      warning: "You get a new key; this one keeps working for 24 hours.",
      run: (confirmButton) => rotateKey(key, confirmButton),
    });
  }
  if (!key.revoked_at) {
    actions.push({
      start: button("Revoke", "text-button delete-button", `Revoke ${key.name}`),
      confirm: button("Yes, revoke", "text-button danger-button", `Yes, revoke ${key.name}`),
      warning: "Anything using it stops at once.",
      run: (confirmButton) => revokeKey(key, confirmButton),
    });
  }
  if (actions.length === 0) return box;

  let current = null;
  const show = (asking) => {
    const previous = current;
    current = asking;
    for (const action of actions) {
      action.start.hidden = Boolean(asking);
      action.confirm.hidden = action !== asking;
    }
    cancel.hidden = !asking;
    badge.textContent = asking ? asking.warning : keyStatus(key).label;
    // Backing out returns focus to the button that asked, not the first one in the row.
    (asking ? cancel : (previous ?? actions[0]).start).focus();
  };
  for (const action of actions) {
    action.confirm.hidden = true;
    action.start.addEventListener("click", () => show(action));
    action.confirm.addEventListener("click", () => action.run(action.confirm));
    box.append(action.start, action.confirm);
  }
  cancel.hidden = true;
  cancel.addEventListener("click", () => show(null));
  // Escape backs out of "Yes, revoke?", as it would out of any question.
  box.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !cancel.hidden) {
      event.preventDefault();
      show(null);
    }
  });
  box.append(cancel);
  return box;
}

/** Shows a just-made key in the "copy it now" box. */
function showNewKey(created, heading) {
  form.hidden = true;
  newKeyHeading.textContent = heading;
  newKeyValue.value = created.key;
  copyStatus.textContent = "";
  newKey.hidden = false;
  newKeyValue.focus();
  newKeyValue.select();
}

async function rotateKey(key, button) {
  button.disabled = true;
  try {
    const created = await requestKeys(`/api/keys/${key.id}/rotate`, { method: "POST" });
    showNewKey(created, `Copy the new key for "${key.name}"`);
    await loadKeys();
  } catch (error) {
    showMessage(listError, `Could not rotate the key. ${error.message}`);
    button.disabled = false;
  }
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
    // The row was rebuilt without its buttons: put focus back on that key, not on the page.
    (rows.querySelector(`tr[data-key-id="${key.id}"] strong`) ?? document.querySelector("#keys-heading")).focus();
    announce(`Revoked “${key.name}”. It no longer works.`);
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
  nameInput.removeAttribute("aria-describedby");
  scopeChoices.removeAttribute("aria-describedby");
  if (!name) {
    nameInput.setAttribute("aria-invalid", "true");
    nameInput.setAttribute("aria-describedby", "form-error");
    showMessage(formError, "Give the key a name.");
    nameInput.focus();
    return;
  }
  if (scopes.length === 0) {
    // Read with the group when focus lands in it.
    scopeChoices.setAttribute("aria-describedby", "form-error");
    showMessage(formError, "Choose at least one permission.");
    scopeChoices.querySelector("input").focus();
    return;
  }

  const days = Number(expirySelect.value);
  const expires_at = days ? new Date(Date.now() + days * 86_400_000).toISOString() : null;
  createButton.disabled = true;
  showMessage(formError);
  try {
    const created = await requestKeys("/api/keys", { method: "POST", body: { name, scopes, expires_at } });
    form.reset();
    showNewKey(created, "Copy your new key now");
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
