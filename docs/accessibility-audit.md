# Accessibility audit (Day 17)

The raw notes from the audit, before any fixes. The README's [Accessibility](../README.md#accessibility) section summarises what changed.

**How:** a local server with a test account (3 tasks, a share link, an API key), in Chromium.

- **axe-core 4.14** on every page.
- **A keyboard-only walk:** Tab, Enter, Escape and Shift+Tab, recording where focus landed after each step.
- **A log of every live region** that changed.
- **A script checking the contrast** of what axe skips: borders, placeholders, the focus ring and disabled text.

## What axe found

**Nothing:** 0 violations on sign in, sign up, the task page and the API keys page. Still 0 for text contrast with every hidden message forced visible (errors, statuses, the import preview, share links, search results). axe could not run on the shared page, whose Content Security Policy blocks every script, so that page was checked by hand.

That is the point of doing the rest by hand: automated checks find roughly a third of real problems. Every problem below passed axe.

## Findings

| # | Where | What happens | Who it hurts | Severity |
| --- | --- | --- | --- | --- |
| 1 | Task list | After **Mark done** or **Delete**, focus jumps to the "Tasks" heading at the top of the list. | Keyboard and screen reader users lose their place: with 50 tasks, they start again from the top after every action. | High |
| 2 | Task list | Adding, completing or deleting a task is never announced. The only thing a screen reader hears is "Loading tasks…". | Screen reader users cannot tell whether the action worked. | High |
| 3 | Every message | Almost every live region (`role="status"`/`"alert"`) starts `hidden` and is shown at the same moment its text is set. Screen readers often miss a region that appears and changes in one step. | Screen reader users miss errors and confirmations, unpredictably. | High |
| 4 | Inputs | Text field, text area and select borders are `#d7d3e5` on white: **1.46:1**. WCAG 1.4.11 needs **3:1** for the edges of controls. | Low vision users cannot see where a field is. | High |
| 5 | API keys | After **Yes, revoke**, the list is rebuilt and focus falls to `<body>`. | Keyboard users are thrown back to the top of the page. | Medium |
| 6 | API keys | **Escape** does not cancel the "Yes, revoke" / "Yes, rotate" step. | Keyboard users expect Escape to back out of a confirmation. | Medium |
| 7 | API keys | "Choose at least one permission" does not move focus to the permissions. The name error is not linked to its field (`aria-describedby`). | Screen reader users hear the error with no field to fix. | Medium |
| 8 | Task page | No skip link: **15 Tab presses** from the top to the first task. | Keyboard users, on every page load. | Medium |
| 9 | Task page | The page header is inside `<main>`, so the "main content" landmark includes the banner, and the two panels are plain regions. | Screen reader users who jump by landmark. | Low |
| 10 | Everywhere | The focus ring `#8d7aec` is 3.19:1 to 3.43:1 against the backgrounds. It passes 3:1, but only just. | Low vision users. | Low |
| 11 | Buttons | Disabled button text is 2.58:1 (opacity .55). WCAG exempts disabled controls. | Nobody, strictly; readability. | Note |

## What already worked

- **Every input has a real `<label>`.** No placeholder stands in for one, and placeholders are 4.97:1.
- **Every button has a name, including in context.** Task buttons read "Delete: Book the dentist", not just "Delete".
- **The task list is a real `<ul>`.** Each task is a list item with its title as a heading and its status as text.
- **Validation errors in the task forms move focus to the field.** The field is marked `aria-invalid`, linked to its error with `aria-describedby`, and cleared as you type. This holds for both New task and Smart Add.
- **Every focusable element has a visible focus ring** (`:focus-visible`), and the Tab order follows the page.
- **All text passes AA.** The lowest are placeholders at 4.97:1; muted grey text is 5.57:1 or more; the shared page's lowest is 6.46:1.
- **The share and import flows already move focus sensibly** (fixed on days 15 and 16).
- **Filters use `aria-pressed`.**

## Motion

The CSS has **no transitions and no animations** at all: hover changes are instant, the strike-through of a done task is static, and the activity feed refresh simply replaces the list. There is nothing that moves, so `prefers-reduced-motion` has nothing to turn off today. The honest fix is a guard, so that anything added later respects it by default.
