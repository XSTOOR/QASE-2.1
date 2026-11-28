# Phase 8.5 — Dynamic components, delayed-API correlation, rendering defects

## Goal
Validate dynamically rendered components against their expected behavior,
correlate delayed API responses with DOM updates, and detect
animation-related rendering defects — reusing the Phase 7 actor for
authorized interactions and the browser layer's network logs for
correlation.

## Files to create
- `server/dynamic/components.js`: archetype registry (data-driven):
  menu/dropdown/submenu, modal/popup, tooltip, expandable-panel, tab,
  search-suggestions/autocomplete, notification, loading-indicator,
  dynamic-form, responsive-nav. Each archetype: detection selector patterns
  (role/aria/tag), appears-when trigger, expected visible-within ms
  (configurable, default from limits), closes-when trigger. Validation
  reuses `server/functional/actions.js` createActor for the interaction
  (authorized, no force) and Phase 7 validateStep semantics for the outcome.
  Component-level statuses: visible-in-time / late / never-appeared /
  content-missing / not-interactive / never-closed.
- `server/dynamic/network.js`: `correlateDelayedContent({logEvents, mutations})`
  — match response timestamps (log.responses: url, status, resourceType, ts)
  to the next grouped UI update event touching the response's plausible
  container; measures response→render latency. Distinguishes: server slow
  (response late) vs frontend slow (response fast, render late) vs stuck
  (response ok, render never). Reuses browser.js openPage log fields — no
  new network listener.
- `server/dynamic/renderingDefects.js`: bounded-interval sampling (default
  150ms, max 40 samples per observation window) of visibility/rect/opacity
  of scoped elements via in-page read (single evaluate per sample, rAF-
  coalesced). Detects: flickering (visibility toggles ≥3 in window),
  unexpected disappearance (visible → gone while animation for it still
  running), wrong position (rect jump > threshold without matching
  transition), layout shift (viewport-relative rect drift > threshold),
  partially-transitioned end state (computed transition property not at
  its declared end value after completion + quiet window), stacking issues
  (z-index + overlap check on animated overlay), element remaining
  partially visible (opacity >0 but visibility hidden or clipped). Per
  defect class, a threshold + sample evidence list. Normal loading
  indicators, skeletons, hover effects are excluded via the archetype
  registry + noise rules (never broad).
- `server/dynamic/stuckStates.js`: monitors scoped elements for
  stuck-loading (loading archetype present beyond timeout), remains-hidden-
  after-successful-response, remains-disabled-after-response,
  detached-while-observed (lifecycle 8.2), incomplete-animation-state
  (8.4). Legitimate waits (aria-busy with an in-flight request) are
  distinguished from genuinely stuck ones via network correlation.

## Acceptance criteria
- [ ] Dropdown opens within the expected window → passes; a seeded
      never-appears dropdown → 'never-appeared'
- [ ] Delayed content after a slow /api response reports response→render
      latency and separates server-slow from frontend-slow
- [ ] A stuck spinner (never dismissed) is detected; a spinner dismissed
      after the response is NOT flagged
- [ ] Flicker fixture (visibility toggling) is detected within the sample
      budget; a hover effect is NOT
- [ ] Element disappearance during an animation is detected with the
      animation id attached

## Tests
- Unit: archetype matching, correlation math (stubbed events), flicker
  detection from sample sequences, stuck-state derivations.
- Browser-gated: new fixtures (animated dropdown, stuck spinner, delayed
  content endpoint, flicker page, disappearance-during-animation page) +
  QA Lab's /api/auth/login (2500ms) and /api/fail.

## Edge cases
- Response arrives but content intentionally loads on the NEXT interaction
  → correlation window expired → honest 'no-correlation' not a defect.
- Multiple concurrent responses → nearest-container matching with ambiguity
  recorded.
