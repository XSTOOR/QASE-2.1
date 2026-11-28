# Phase 8.3 — SPA navigation and route detection

## Goal
Detect client-side navigation without full reloads — URL-based signals AND
content changes that leave the URL untouched — and trigger the right
inspection/snapshot follow-ups.

## Files to create
- `server/dynamic/spa.js`: `createSpaMonitor({page, session, onNavigation})`.
  In-page `SPA_SCRIPT` (self-contained, `__qaseSpaWatch`): wraps
  history.pushState/replaceState, listens popstate + hashchange, records
  {from, to, signal, timestamp, documentKey}; Node-side polls the watch and
  correlates with `revalidation.js` `detectTransition` (URL changed +
  document key unchanged = SPA route change; document key changed = full
  navigation).
- `server/dynamic/routeContent.js`: content-without-URL detection — when a
  grouped UI update event (8.2) changes >25% of the main-content fingerprint
  (text-join of the main landmark) with NO URL change and NO document key
  change, emit a route-content-change event (kind 'soft-navigation').
  Threshold configurable. Honest: below threshold = content update, not
  navigation.
- Post-navigation hooks: fire the Phase 3 inspection re-run and Phase 4
  snapshot capture (via the snapshotMonitor's captureAfterNavigation seam)
  — reuse, do NOT re-implement. Route→content association: new content
  grouped events after a navigation carry the new route URL.

## Acceptance criteria
- [ ] pushState route change detected with from/to URLs and timestamps,
      WITHOUT a full document key change
- [ ] back/forward (popstate) detected; hashchange detected as its own signal
- [ ] Full reload is reported as document navigation, never as SPA
- [ ] Content swap with unchanged URL is detected as soft-navigation when the
      main-content threshold is exceeded
- [ ] After any detected navigation, the snapshot monitor captures and the
      new content is associated with the new route

## Tests
- Unit: spa signal correlation (stub), routeContent threshold semantics.
- Browser-gated: fixture with pushState link, hash link, back/forward via
  history API, a full reload link, and a URL-preserving content swap
  (new fixture 'spa-mixed').

## Edge cases
- replaceState (no nav entry) → recorded with signal 'replaceState', kind
  'url-update' not 'navigation' unless content also changed.
- popstate to the same URL → recorded, no duplicate event (idempotent by
  documentKey+url+ts window).
- Navigation during monitoring → document key change flushes the watch state.
