const form = document.querySelector("#auth-form");
const button = form.querySelector("button[type=submit]");
const fields = form.elements;
const errorMessage = document.querySelector("#auth-error");
const signup = form.dataset.mode === "signup";
const notice = document.querySelector("#auth-notice");

if (notice && new URLSearchParams(location.search).get("created") === "1") {
  notice.hidden = false;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (button.disabled) return;

  button.disabled = true;
  // The alert stays in the page, empty: a screen reader hears it when the text arrives.
  errorMessage.textContent = "";
  const timeout = AbortSignal.timeout(10000);
  try {
    const response = await fetch(form.action, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: fields.email.value, password: fields.password.value }),
      signal: timeout,
    });
    if (!response.ok) {
      const reply = await response.json().catch(() => null);
      const retryAfter = Number(response.headers.get("Retry-After"));
      errorMessage.textContent = response.status === 429 && retryAfter > 0
        ? `Too many login attempts. Wait ${retryAfter}s and try again.`
        : reply?.error ?? `The server returned HTTP ${response.status}.`;
      return;
    }

    form.reset();
    location.replace(signup ? "/login?created=1" : "/");
  } catch {
    errorMessage.textContent = timeout.aborted
      ? "The server took too long to respond."
      : "Could not reach the server. Check that it is running.";
  } finally {
    button.disabled = false;
  }
});
