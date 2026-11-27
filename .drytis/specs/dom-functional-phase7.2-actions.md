# Phase 7.2 — Interaction Execution Layer (Playwright verbs)

## Goal
Execute supported interactions via a `server/functional/actions.js` actor that
reuses the EXISTING browser (`createQaBrowser`), never launches its own. Verbs:
click, double-click (where applicable), fill, type, select option, check, uncheck,
radio select, hover, focus, blur, keyboard (Tab, Shift+Tab, Enter, Space, arrows,
Escape). Every verb is chosen by element type from the Phase 7.1 inventory.

## Files to create
- `server/functional/actions.js` — `createActor({browser, bridge, session, page})`.
  Each verb wraps the existing primitives: clicks go through `browser.interact` +
  `browser.activate` (NEVER `locator.click({force:true})`; actionability checks and
  timeouts are Playwright defaults + configurable `timeouts`); fill/type cap at
  2000 chars; select via `selectOption`; check/uncheck/radio via locator state
  inspection + `activate`; hover/focus via `locator.hover()`/`locator.focus()`
  (new capability — today only detectors/interactions.js has hover, page-only);
  keyboard via `page.keyboard.press` (Tab traversal, Enter/Space activation,
  Escape close, arrows). DESTRUCTIVE regex refusal BEFORE acting (copy
  server/qa/explorer.js L18 pattern) with recorded refusal — the same list
  extended with Phase 7 destructive terms (delete, remove, pay, purchase,
  publish, submit-irreversible...).
- `server/functional/sync.js` — wait/synchronization manager: bounded retries
  (default 1) for transient failures only, revalidate element before retry
  (re-run Phase 3 extraction for the stale selector), NEVER retry potentially
  duplicating actions (clicks on submit-type controls), no fixed sleeps,
  no network-idle waits. Timeout failures recorded as sync-timeout category,
  SEPARATE from functional defects.
- `server/functional/revalidation.js` — dynamic DOM support: after any action,
  detect detached/stale references via the Phase 3 selector re-query; re-identify
  via fingerprint; SPA navigation detected via URL change without document
  navigation (Phase 4 document-identity signal); page reload/navigation mid-step
  → re-settle and re-locate; refuse to interact with detached references.

## Reuse
- `browser.interact`, `browser.activate`, `browser.pointAt`, `browser.goto`,
  `browser.settle` from server/qa/browser.js — the ONLY acting primitives.
- `permitWritesFor(windowMs, work)` for authorized windows (sign-in style) —
  the new form-submission authorization is built on THIS primitive, not a new gate.
- DESTRUCTIVE regex + `blocked` accounting from explorer.js.

## Safety
- No forced clicks, no bypassing browser restrictions.
- Form submissions that create persistent records → blocked unless
  `session.functionalAuthorization` grants the window (Phase 7.5 wires config).
- The QA fixture counter (`__qaseInteractionCounter`) — no synthetic instrument;
  real state verification only.

## Acceptance criteria
- [ ] Click on a working fixture button produces observable state change the actor
      can detect (and a no-op button is detected as non-responsive — dispatched vs
      observable vs functional distinction)
- [ ] fill+type into text/email/password/number/search inputs accepts synthetic
      data; password values never logged or persisted
- [ ] select/check/uncheck/radio verbs change state; tab/menu/accordion verbs open
      and close
- [ ] Hover/focus/keyboard verbs drive real focus (focusin/focusout recorded via
      observation, not instrumentation)
- [ ] Destructive-labeled control interaction is refused and recorded BEFORE any
      dispatch
- [ ] Stale element → revalidation re-locates by fingerprint or fails honestly
      as sync failure, never silently passes
- [ ] Retries bounded, element revalidated first; no duplicate submit retries

## Tests
- `server/functional/actions.browser.test.js` (gated), `sync.test.js`,
  `revalidation.browser.test.js` against a NEW fixture file (Phase 7.6 adds
  `server/functional/fixtures.js` with working + broken controls; interim: use
  startQaLab existing controls).
