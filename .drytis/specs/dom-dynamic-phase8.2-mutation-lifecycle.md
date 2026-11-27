# Phase 8.2 — Mutation collection, grouping, and element lifecycle tracking

## Goal
Node-side collection and interpretation of the recorder's records: grouping
related mutations into UI update events, deriving element lifecycle
transitions, applying noise rules, and emitting the structured dynamic-event
records with the full field table.

## Files to create
- `server/dynamic/collector.js`: `collectMutations({page, session, runStore,
  limits})` — drains `__qaseMutRec.read()`, converts to records (previous/
  current state, element descriptor, fingerprint, parent reference, pageUrl,
  runId, testStepId, timestamp, batchId); per-element dedup of identical
  attribute flips within the window; `MAX_MUTATION_RECORDS` default 2000 per
  read with honest dropped counts.
- `server/dynamic/grouping.js`: `groupMutations(records, {windowMs = 150,
  elementWindowMs = 300})` — batches whose records fall inside a time window
  sharing ancestor containers become ONE UI update event (kind: e.g.
  'component-render', 'content-update', 'list-refresh', 'attribute-toggle').
  Records never discarded — grouped.
- `server/dynamic/lifecycle.js`: derive lifecycle events from grouped
  updates: created / removed / replaced / became-visible / became-hidden /
  enabled / disabled / moved-parent / detached-during-test /
  interactive-state-change. Previous + current state per event; identity via
  the in-page fingerprint string reconciled with Phase 3 fingerprint records
  when the inspection is available (fingerprint match by cssSelector).
- `server/dynamic/noiseFilter.js`: reuses `server/dom/noiseRules.js`
  `createNoiseRules` — default dynamic rule set (loading-indicator selector
  patterns, skeleton, live-counter `aria-live`, timestamp attribute/value
  patterns, rotating banners via infinite-animation + carousel classes) as
  DATA rules; `appliedRules` recorded per event. Configurable via
  `QASE_DYNAMIC_NOISE_RULES` (JSON) — custom replaces same-id defaults, never
  broad ignore. Never ignores: element disappearance, broken navigation,
  stuck loading (spinner present > timeout), failed interactions.

## Record shape (persisted via runStore commit 'dynamic-event', checkpoint:true)
Project ID, Test Run ID, Page URL, Test Step ID, Event ID, Element
Fingerprint, Mutation Type (added/removed/attribute/text/class/style/
structure), Previous State, Current State, Animation ID/Type/State (null for
non-animation events), Timestamp, Snapshot Reference, Evidence Reference,
Classification (Phase 8.6 fills), Grouping kind, Noise rules applied.

## Acceptance criteria
- [ ] A fixture that re-renders a subtree produces ONE grouped UI update
      event, not 12 mutation rows
- [ ] Lifecycle events distinguish removed-from-DOM vs hidden-via-CSS vs
      moved-parent
- [ ] Noise rules mark the live-counter fixture as ignored WITH the applied
      rule id recorded, while the element-disappearance fixture is NOT
      ignored
- [ ] Duplicate rapid attribute toggles within the window dedup to the final
      state with occurrence count

## Tests
- Unit: collector (stub page.evaluate), grouping (window semantics),
  lifecycle (state derivation matrix), noiseFilter (rule application +
  recording, never-broad-ignore invariants).
- Browser-gated: fixture page with re-render, toggles, live counter, removal.

## Edge cases
- Mutation storm (thousands) → ring overflow + read cap produce honest
  dropped counts, never fabricated completeness.
- Elements moving between containers → moved-parent, not removed+added.
