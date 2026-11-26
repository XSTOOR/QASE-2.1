# Phase 3.4 — Frames, Shadow DOM, dynamic pages, large-DOM control, honest statuses

Branch: MANOJ.

## Goal
Iframe inspection (Requirement 7), Shadow DOM (Requirement 8), dynamic/JS-rendered pages
(Requirement 9), controlled traversal for huge DOMs (Requirement 11), and the honest
status reporting model (Requirement 6 of §Error handling).

## Files
- NEW `server/dom/frames.js` — enumerate iframe elements + frame URLs + hierarchy via the
  Playwright page's frames; recurse into ACCESSIBLE frames (same-origin or otherwise
  reachable), associating every element record with its frame id. Cross-origin /
  unreachable frames → inspection record `status: 'skipped'` with reason; never bypass
  browser security.
- NEW `server/dom/shadow.js` — for elements with `shadowRoot` (open only): walk the shadow
  tree with the same extract pipeline, records carry `shadowHostElementId` preserving
  host relationships; closed shadow roots → `skipped` + reason ("closed shadow root").
- NEW `server/dom/settle.js` — dynamic-content handling: controlled wait via
  `page.waitForLoadState('domcontentloaded')` + a MutationObserver idle window (e.g. 300ms
  quiet, configurable), NO fixed long sleeps, NO indefinite waits; re-inspection on DOM
  growth; timestamp + page URL recorded per inspection; stale/detached elements dropped
  with reason.
- MODIFY `server/dom/extract.js` (from 3.2) — traversal limits (`maxNodes`, default
  20_000; `maxDepth`, default 32): when a limit is hit → status PARTIAL with
  `reason: 'traversal limit reached'`, counts recorded (discovered/inspected/excluded/
  uninspected) — never silent skipping.
- NEW `server/dom/status.js` — status computation: COMPLETED (all applicable inspected),
  PARTIAL (some elements/frames skipped or failed — with itemized reasons), FAILED
  (critical failure e.g. CDP/browser death), SKIPPED (whole area excluded with reason).

## Acceptance criteria
- [ ] Elements inside an accessible iframe are extracted and associated to that frame; an unreachable frame appears as a skipped record with reason.
- [ ] Open shadow-root elements extracted with host linkage; closed roots reported skipped with reason.
- [ ] JS-rendered fixture (SPA) yields complete inventory after controlled settle; inspection timestamp + URL recorded; no fixed-delay sleeps (asserted: total settle time bounded).
- [ ] 5000+ node fixture honors maxNodes/maxDepth and reports PARTIAL with honest counts when the limit is hit.
- [ ] Mid-inspection navigation → PARTIAL with recorded cause, not COMPLETED.

## Edge cases
- Frame detaches mid-inspection → its elements marked, status PARTIAL.
- MutationObserver never settles (infinite churn) → bounded window then PARTIAL with reason "DOM kept changing during inspection".
