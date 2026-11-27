# DOM-Based Functional and Interaction Testing Engine (Phase 7) — Delivery Report

## Implementation summary

Phase 7 adds a DOM-driven functional testing layer on top of the rebuilt QASE
architecture, reusing Phase 3 (DOM Inspection) and Phase 4 (DOM Snapshot/Change
Detection) surfaces with zero duplication:

- **server/functional/inventory.js + scenarios.js** (Phase 7.1): interactive
  element inventory from a Phase 3 inspection — semantic HTML + ARIA only
  (never click-handler guessing) — and per-type scenario generation with
  unknown expectations classified as `requires validation`.
- **server/functional/actions.js, sync.js, revalidation.js** (Phase 7.2): the
  interaction actor — click, double-click, fill, type, select, check/uncheck,
  radio, hover, focus, keyboard (Tab/Shift+Tab/Enter/Space/arrows/Escape),
  Playwright locators only (no force-clicks), destructive-label refusal
  BEFORE dispatch, per-action before/after evidence with password values
  never recorded (length only), bounded transient-only retries with
  revalidation first, no-retry for possibly-duplicating submit actions,
  stale-locator revalidation and document/spa/none transition detection.
- **server/functional/testdata.js, oracles.js, validation.js,
  classification.js, forms.js** (Phase 7.3): synthetic constraint-aware test
  data, outcome oracles (navigation/content/ARIA-state/focus/errors/form
  validation), expected-vs-actual validation where Pass requires verified
  expected behavior (no-response with expectation = failed; without
  expectation = inconclusive), six finding classes with severity by impact,
  form validation with native vs custom message separation.
- **server/functional/evidence.js, findings.js** (Phase 7.4): failure-only
  evidence collection (screenshots + DOM evidence, redacted), defect reports
  with the full field table, fingerprint-based duplicate consolidation.
- **server/functional/engine.js, functionalBridge.js** (Phase 7.5): full-cycle
  orchestration (inspection → inventory → scenarios → execution → validation →
  findings → honest summary), and the opt-in bridge wired into QA, SQA and
  Founder engines following the snapshotBridge pattern exactly — flag-gated,
  default OFF, fire-and-guarded, disposed in the run's finally, never altering
  workflows or outcomes.
- **server/functional/fixtures.js, matrix.browser.test.js** (Phase 7.6): the
  29-scenario validation matrix on real Chromium.

## Test execution results

| Suite | Tests | Pass | Fail | Skipped (browser-gated) |
|---|---|---|---|---|
| functional unit (`server/functional/*.test.js`) | 171 | 123 | 0 | 48 |
| matrix browser (`matrix.browser.test.js`) | 29 | 29 | 0 | 0 |
| other functional browser suites | 19 | 19 | 0 | 0 |
| engine browser (fixture lab) | 2 | 2 | 0 | 0 |
| dom suite (Phase 3/4 regression) | 208 | 186 | 0 | 22 |
| Full `npm test` | 2179 | 2122 | 9 pre-existing | 47 |

The 9 full-suite failures are the documented pre-existing baseline (webkit
libgstreamer launches, postgres migration-order, engine.integration timeout) —
identical with and without Phase 7 changes; run was cut at the 1500s window
with engine.integration.test.js at 1047s.

Matrix failures drove three real engine fixes:
1. **Selector validation gap (S24)**: `validateSelectors` ran before selectors
   were built — extraction records carry no `cssSelector`, so the validation
   map was empty and every element was `unvalidated`, hiding
   ambiguous/duplicate-selector diagnostics. Selectors are now generated onto
   inventory records before validation.
2. **Non-queryable text selectors (S24)**: the stored CSS selector used the
   Playwright `:has-text()` dialect, which `document.querySelectorAll` cannot
   parse — the passive validation always failed on it. Text candidates now use
   a positional CSS path; text matching lives in XPath.
3. **Custom-validation reachability (S13)**: the form fixture's native
   `minlength=10` blocked the submit event before the custom JS handler could
   display the field-associated message. The fixture now enforces the length
   rule in custom JS only, which is the scenario the engine must observe.

Plus honest error propagation: a failed Phase 3 inspection now surfaces as a
`failed` functional report with `DOM inspection failed: <cause>` instead of a
silent `blocked` with no error.

## Sample functional report fields

projectId, runId, pageUrl, startedAt/completedAt, status
(completed/partially completed/failed/blocked), inspectionId, inventory
{total, excluded, actionable}, steps[] (each: testStepId, interactionType,
elementName/elementType, cssSelector/xpathSelector, status, dispatched,
changedChannels, expected/actual, timestamp, durationMs, syncFailure),
findings[] (source, detector, category, severity, confidence, title,
expected/actual, reproductionSteps, fingerprint, data{priority, severityLabel,
module, elementName, elementType, consoleErrors, networkFailures,
evidenceIds}), observations[], summary{total, passed, failed, blocked,
skipped, inconclusive, verifiedDefects, syncFailures, findings, observations}.

## Known limitations

- No drag-and-drop support.
- Closed shadow roots and cross-origin frames are skipped with reasons
  (inherited from Phase 3).
- Phases 5 (CSS/Layout) and 6 (Accessibility) do not exist in the rebuilt
  architecture — the prompt's claim of completed Phases 1–6 is a documented
  deviation; Phase 7 reuses what exists (Phases 3–4 plus QA detectors).
- SQA/Founder integration is bounded to read-only interactions
  (allowWrites:false hard-wired); form submissions are never authorized there.
- No native-app/mobile device input (browser only).

## Files created / modified

Created: server/functional/{status,inventory,scenarios,actions,sync,
revalidation,testdata,oracles,validation,classification,forms,evidence,
findings,engine,functionalBridge,fixtures}.js and their 12 test files
(+ matrix.browser.test.js).
Modified: server/qa/engine.js (opt-in flag + bridge wiring), server/sqa/
engine.js, server/founder/engine.js (opt-in wiring), server/dom/engine.js
(selector-before-validation fix), server/dom/selectors.js (queryable text
strategy), server/dom/selectors.test.js, server/functional/fixtures.js
(custom-validation reachability), package.json (test glob).

## Phase 7 completion criteria

| Criterion | Status |
|---|---|
| R1 interactive element identification with full descriptors | Done (inventory.js) |
| R2 scenario generation from actual DOM, no invented expectations | Done (scenarios.js) |
| R3 button testing incl. no-response, wrong-action, stuck states | Done (S01–S03) |
| R4 link/navigation testing, JS-control vs broken-link distinction | Done (S04–S06) |
| R5 input testing with synthetic data | Done (S07–S08) |
| R6 dropdown/checkbox/radio group behavior | Done (S10–S12) |
| R7 interaction methods, state validation after every action | Done (actions.js) |
| R8 form validation, native vs custom, no unauthorized submissions | Done (S09, S13) |
| R9 expected-vs-actual with full step records and honest statuses | Done (validation.js) |
| R10 non-responsive detection (dispatched ≠ observable ≠ functional) | Done (nonResponsive) |
| R11 dynamic DOM/SPA handling, revalidation, stable locators | Done (S19–S21) |
| R12 wait/sync management, no fixed delays, bounded retries | Done (sync.js) |
| R13 failure-only redacted evidence, QASE association | Done (S28) |
| Safe defaults; destructive actions require explicit authorization | Done (S27) |
| Synthetic test data by field type | Done (S26) |
| Finding classification, severity, duplicate consolidation | Done (S25) |
| QA/SQA/Founder integration without workflow changes | Done (flags-off regression S29) |
| 29-scenario validation on real Chromium | Done — 29/29 |
| Honest summary counts; never a Pass without verified behavior | Done |
