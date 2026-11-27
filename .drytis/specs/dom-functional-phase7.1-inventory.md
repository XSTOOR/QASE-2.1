# Phase 7.1 — Interactive Element Inventory & Scenario Generation

## Goal
Keep DOM inspection (Phase 3) separate from functional execution (Phase 7) per the
customer's recommendation. New module tree `server/functional/` that CONSUMES the
Phase 3 `runDomInspection` output and produces (a) an interactive-element inventory
and (b) generated functional test scenarios. No acting yet — this phase is read-only.

## Deviation to document (spec 0)
The Phase 7 prompt claims completed Phase 5 (CSS/layout) and Phase 6 (accessibility)
engines. They do not exist in the repo — verified by researcher recon. The real chain
is Phase 3 (inspection) → Phase 4 (snapshot/diff) → Phase 7. Phase 7 therefore reuses
Phase 3/4 outputs and the pre-existing interaction layer in `server/qa/*` only.
No CSS/layout or accessibility engine integration will be faked.

## Files to create
- `server/functional/inventory.js` — `buildInteractiveInventory(inspection)`:
  filters Phase 3 element records to interactive elements. Interactive set: button,
  a[href|role=link], input (text/password/email/number/search/date/tel/url/checkbox/
  radio/file…), textarea, select, form, [role=tab|menuitem|menu|dialog|button|
  checkbox|radio|link|textbox|searchbox|combobox|listbox|option|switch], details/
  summary, elements with tabindex, custom components with ARIA roles from the
  supported-interactive set. NOT every element with a click handler (Requirement 1:
  semantic HTML + accessibility + behavior, never click-event guessing).
- `server/functional/elementModel.js` — per-element functional descriptor:
  {elementId, tagName, elementType (button/link/text-input/password/textarea/select/
  checkbox/radio/form/tab/menu-item/menu/search-field/expandable/dialog-control/custom),
  role, accessibleName, cssSelector, xpathSelector, parentElementId, pageUrl, frameId,
  visibilityState, enabled, readonly, required, checkedOrSelected (safe inspect only),
  confidence (high/medium/low from Phase 3 selectorReliability + classification),
  raw: Phase 3 record reference}.
- `server/functional/scenarios.js` — `generateScenarios(inventory, {testCases})`:
  per element, applicable scenario types ONLY (button→click-response; link→
  destination-and-navigation; text field→input acceptance/validation; select→
  options-and-selection; checkbox→check-uncheck; radio→group selection; form→
  required/validation; tab→content-switch; menu→open-close-navigate; search→input-
  result). Scenario carries {scenarioId, elementId, interactionType, expectedSource,
  expected (or null + validation-required), applicability reason}. No invented
  expectations: when expected result is unknown → `requiresValidation: true`.
  Approved expectations from QASE test cases/plan items where available.
- `server/functional/status.js` — frozen execution statuses for steps
  (passed/failed/blocked/skipped/inconclusive) and scenario-level
  completed/partially completed (WITH SPACE — repo convention)/failed/blocked.

## Reuse (do not duplicate)
- Phase 3 `runDomInspection` element records (server/dom/engine.js) — the only DOM
  extraction source. `buildCssSelector`/`buildXPath`/`selectorReliability` from
  server/dom/selectors.js are already in those records.
- `not_applicable` convention: scenarios not applicable to an element are simply
  not generated; when inventory classification is uncertain → inconclusive.

## Acceptance criteria
- [ ] Inventory contains exactly the interactive elements of a fixture page — a
      div with an onclick is NOT classified interactive unless semantics/ARIA
      justify it (fixture proves both sides)
- [ ] Every inventory entry carries the full element descriptor field list from
      Requirement 1
- [ ] Scenario generation emits only applicable interactions per element type and
      marks unknown expectations as requiresValidation, never inventing outcomes
- [ ] Sensitive values never enter inventory (Phase 3 redaction preserved —
      password field value absent)
- [ ] Unit tests for inventory/classification/scenarios/status; no acting, no
      browser launch

## Tests
- `server/functional/inventory.test.js`, `scenarios.test.js`, `status.test.js`
  on synthetic Phase 3-shaped records + one browser-gated test running
  `runDomInspection` on startQaLab and checking inventory content.
