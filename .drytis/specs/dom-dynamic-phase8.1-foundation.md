# Phase 8.1 — Foundation: CDP Animation subscription + dynamic status model + in-page mutation recorder

## Goal
The reusable foundation for the Dynamic DOM, SPA and Animation Testing Engine:
(a) extend the Phase 3 CDP connection manager with event subscription that
survives session re-opens (needed for the CDP Animation domain), (b) the
Phase 8 record/status model, (c) the self-contained in-page mutation
recorder script that queues records for Node-side retrieval.

## Files to create / modify
- MODIFY `server/dom/cdp.js`: add `subscribe(page, event, handler)` +
  `unsubscribe` + `withDomain(page, 'Animation', fn)` guard; subscriptions
  re-attached when a session is re-opened after navigation; `dispose()`
  issues `Animation.disable` when the domain was enabled. Keep every existing
  export intact (additive only). NO new CDP manager, NO new browser instance.
- CREATE `server/dynamic/status.js`: DYNAMIC_VERSION '1.0.0'; frozen
  DYNAMIC_STATUS enum — 'completed', 'partially completed' (WITH SPACE),
  'failed', 'skipped' — matching Phase 3/4/7 conventions; event id helper.
- CREATE `server/dynamic/recorder.js`: `MUTATION_RECORDER_SCRIPT` — a
  self-contained, `__qase`-prefixed string installed per page (guard
  `if (window.__qaseMutRec) return;`). MutationObserver with
  {childList, attributes, attributeOldValue, characterData,
  characterDataOldValue, subtree} configurable; scope selector option (default
  'document.body'); ring buffer (default cap 500, overflow counter);
  microtask batch coalescing; per-record: mutationType, target descriptor
  (tag, id, classes, in-page stable fingerprint string, parent descriptor),
  timestamp, batch id; `__qaseMutRec.read()` drains records; API to pause/
  resume/disconnect. Never modifies the DOM itself.

## Acceptance criteria
- [ ] The manager subscribes to `Animation.animationStarted`-style events and
      re-attaches after a simulated navigation session re-open (unit test
      with stub CDPSession)
- [ ] `Animation.enable`/`Animation.disable` are issued in the domain guard,
      and disable runs on dispose
- [ ] The recorder script installs once per document, ignores `__qase`-owned
      nodes, and drains records from Node via page.evaluate
- [ ] Ring-buffer overflow is reported honestly as a dropped count, not
      silent truncation
- [ ] Zero behavioral change when no Phase 8 flag is set (regression: dom
      cdp tests + qa tests green)

## Tests
- Unit: `server/dynamic/status.test.js`, `server/dynamic/recorder.test.js`
  (script string validation: self-contained, __qase prefixes, no imports),
  extension tests in `server/dom/cdp.test.js` (subscription re-attach, domain
  enable/disable, dispose cleanup).
- Browser-gated: install the recorder on a fixture page, trigger DOM
  changes, drain and verify records + batching + overflow.

## Edge cases
- Navigation while recorder installed → new document = fresh recorder
  (stamped per document); Node-side sees a documentKey change.
- attributeOldValue/characterDataOldValue large values → truncated to 200
  chars server-side, redacted by the security boundary later.
