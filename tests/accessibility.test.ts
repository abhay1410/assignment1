import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { startApiServer } from "./api-helpers.ts";

// ---- axe-core on every page ------------------------------------------------------------
// The pages as the server sends them, in jsdom, checked by axe-core: labels, names, roles,
// landmarks, lists, ARIA attributes, document language, headings. jsdom has no layout, so
// colour contrast is checked separately below, from the stylesheet.
// What axe cannot check (where focus goes, what is announced) was checked by hand; see
// docs/accessibility-audit.md.

const axeSource = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

async function axeViolations(html: string, url: string, prepare?: (document: Document) => void) {
  const dom = new JSDOM(html, { url, runScripts: "outside-only" });
  prepare?.(dom.window.document);
  dom.window.eval(axeSource);
  const axe = (dom.window as unknown as { axe: { run: Function } }).axe;
  const result = await axe.run(dom.window.document, { rules: { "color-contrast": { enabled: false } } });
  dom.window.close();
  // Copied into this realm's arrays: jsdom's own Array is a different class to assert.deepEqual.
  return [...(result.violations as { id: string; nodes: { target: string[] }[] }[])]
    .map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`);
}

/** Adds two tasks the way tracker.js renders them, so the list and its buttons are checked too. */
function renderTasks(document: Document) {
  const template = document.querySelector<HTMLTemplateElement>("#task-template")!;
  const list = document.querySelector("#task-list")!;
  for (const [title, status] of [["Call the plumber", "todo"], ["File taxes", "done"]]) {
    const card = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    card.dataset.status = status;
    card.querySelector(".task-title")!.textContent = title;
    for (const button of card.querySelectorAll(".task-actions button, .new-link-button")) {
      button.setAttribute("aria-label", `${button.textContent!.trim()}: ${title}`);
    }
    list.append(card);
  }
}

test("axe finds no violations on any page, signed in or out, with tasks in the list", async (t) => {
  const { baseUrl, signIn } = await startApiServer(t);
  const alice = signIn("alice@example.test");
  const task = await (await alice.call("POST", "/tasks", { title: "Shared one" })).json();
  const { url: sharedUrl } = await (await alice.call("POST", `/tasks/${task.id}/share`)).json();

  const pages: [string, () => Promise<Response>, ((document: Document) => void)?][] = [
    ["/login", () => fetch(`${baseUrl}/login`)],
    ["/signup", () => fetch(`${baseUrl}/signup`)],
    ["/", () => alice.call("GET", "/"), renderTasks],
    ["/api-keys", () => alice.call("GET", "/api-keys")],
    ["/shared/…", () => fetch(sharedUrl)],
  ];
  for (const [name, load, prepare] of pages) {
    const response = await load();
    assert.equal(response.status, 200, name);
    const html = await response.text();
    assert.deepEqual(await axeViolations(html, response.url, prepare), [], name);

    // axe accepts a placeholder as a field's name. We do not: a placeholder disappears as soon as
    // you type, and is often not read at all. Every field needs a <label>, or an explicit name.
    const { document } = new JSDOM(html).window;
    prepare?.(document);
    for (const field of document.querySelectorAll("input:not([type=hidden]), textarea, select")) {
      const labelled = (field as HTMLInputElement).labels?.length || field.hasAttribute("aria-label") || field.hasAttribute("aria-labelledby");
      assert.ok(labelled, `${name}: ${field.outerHTML.slice(0, 80)} has no label`);
    }
  }
});

test("Messages are announced: live regions are in the page from the start, and so is the announcer", async (t) => {
  const { baseUrl, signIn } = await startApiServer(t);
  const alice = signIn("alice@example.test");
  for (const path of ["/", "/api-keys", "/login", "/signup"]) {
    const signedIn = path === "/" || path === "/api-keys";
    const response = signedIn ? await alice.call("GET", path) : await fetch(baseUrl + path);
    const { document } = new JSDOM(await response.text()).window;
    for (const region of document.querySelectorAll("[role=status], [role=alert]")) {
      // Only a region whose text never changes may start hidden ("Loading…" is shown and hidden whole).
      if (region.hasAttribute("hidden")) {
        assert.ok(region.textContent!.trim(), `${path}: #${region.id} starts hidden, so its first message may not be read`);
      }
    }
    if (path === "/" || path === "/api-keys") {
      const announcer = document.querySelector("#announcer")!;
      assert.equal(announcer.getAttribute("aria-live"), "polite", path);
      assert.equal(announcer.textContent, "", `${path}: empty until something happens`);
      // The skip link is the first thing Tab reaches, and its target can take focus.
      const first = document.querySelector("a[href], button, input, select, textarea")!;
      assert.ok(first.classList.contains("skip-link"), `${path}: skip link first`);
      const target = document.querySelector(first.getAttribute("href")!)!;
      assert.equal(target.getAttribute("tabindex"), "-1", `${path}: the skip link's target can take focus`);
      assert.ok(!document.querySelector("main .page-header"), `${path}: the page header is outside <main>`);
    }
  }
});

// ---- Contrast --------------------------------------------------------------------------
// Every text and background pair the stylesheet ships, checked against WCAG AA: 4.5:1 for text,
// 3:1 for the edges of controls and the focus ring. Each colour must still be in styles.css,
// so changing a colour without checking it here fails this test.

const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const variable = (name: string) => new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`).exec(css)![1];
const primary = variable("primary");
const muted = variable("muted");
const danger = variable("danger");

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const text = 4.5;
const ui = 3;
const white = "#ffffff";
const pairs: [string, string, string, number][] = [
  ["body text on the page", "#201d31", "#f7f7fb", text],
  ["body text on a panel", "#201d31", white, text],
  ["muted text on a panel", muted, white, text],
  ["muted text on the page", muted, "#f7f7fb", text],
  ["muted text in a search result", muted, "#faf9fe", text],
  ["muted text in the share panel", muted, "#f6f9fc", text],
  ["muted text in the import preview", muted, "#f7f6fc", text],
  ["muted text in the new key box", muted, "#f4fbf7", text],
  ["task count", muted, "#f1eff7", text],
  ["filter buttons", muted, "#f2f0f8", text],
  ["pressed filter", primary, white, text],
  ["primary button", white, primary, text],
  ["danger button", white, danger, text],
  ["text button", primary, "#f1edff", text],
  ["text button, hovered", primary, "#e8e0ff", text],
  ["delete button and errors", danger, white, text],
  ["delete button, hovered", danger, "#fceef1", text],
  ["Todo label", "#51476b", "#f0edf7", text],
  ["In progress label", "#744b08", "#fff1cf", text],
  ["Done label", "#176446", "#e3f5eb", text],
  ["Smart Add label", primary, "#eee9ff", text],
  ["Shared label", "#0b5b74", "#ddf3fa", text],
  ["account created notice", "#245f49", "#edf8f1", text],
  ["active key", "#245f49", white, text],
  ["retiring key and low quota", "#8a5a00", white, text],
  ["placeholder", "#6f6b81", "#fcfbfe", text],
  ["field border on a panel", "#8a85a2", white, ui],
  ["field border on its own background", "#8a85a2", "#fcfbfe", ui],
  ["share link border in the share panel", "#8a85a2", "#f6f9fc", ui],
  ["invalid field border", danger, "#fcfbfe", ui],
  ["focus ring on the page", primary, "#f7f7fb", ui],
  ["focus ring on a panel", primary, white, ui],
  ["focus ring in the new key box", primary, "#f4fbf7", ui],
  ["search match bar", primary, "#ece9f6", ui],
];

test("Every colour pair we ship meets WCAG AA contrast", () => {
  const failures: string[] = [];
  for (const [name, foreground, background, minimum] of pairs) {
    for (const colour of [foreground, background]) {
      if (colour !== white && !css.toLowerCase().includes(colour)) failures.push(`${name}: ${colour} is no longer in styles.css; update this table`);
    }
    const ratio = contrast(foreground, background);
    if (ratio < minimum) failures.push(`${name}: ${foreground} on ${background} is ${ratio.toFixed(2)}:1, needs ${minimum}:1`);
  }
  assert.deepEqual(failures, []);
  assert.match(css, /:focus-visible \{\s*[^}]*outline: 3px solid var\(--primary\)/, "the focus ring uses the checked colour");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});
