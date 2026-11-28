# Phase 7.5 — Orchestration Engine & QA/SQA/Founder Integration

## Goal
`server/functional/engine.js` — `runFunctionalTests({session, runStore, bridge,
page, url, env, testCases, authorization, artifactStore, signal})` orchestrating
the 5-step cycle: identify → generate → execute → validate → report. Opt-in
integration with QA/SQA/Founder run modes following the snapshotBridge pattern
EXACTLY (enabled flag, null when disabled, `let functionalBridge = null` declared
before the try, teardown in finally, never alters existing run outcomes).

## Engine flow
1. `runDomInspection` (Phase 3, existing) → inventory (7.1)
2. generateScenarios (7.1) with testCases (existing qa_plan_items/test case
   structures where applicable)
3. per scenario: actor verb (7.2) → oracles+validation (7.3) → evidence on
   failure (7.4) → step record
4. findings for verified defects (7.4) through existing triage/publishing
5. structured execution report: full field table (Project ID, Test Run ID,
   Test Case ID, Test Step ID, Page URL, Element ID, Element Type, Interaction
   Type, Expected, Actual, Execution Status, Duration, Evidence, Error Details,
   Timestamp) + summary counts (total cases/steps, passed/failed/blocked/
   skipped/inconclusive, verified/potential defects, environment failures) —
   counts must match records exactly; skipped/blocked/inconclusive NEVER counted
   passed.
6. Run-level status: completed / partially completed (SPACE) / failed / blocked;
   individual step statuses preserved always. Unexecuted steps never Passed.

## Authorization model (NEW, built on existing primitives)
`session.functionalAuthorization` (or engine options): {allowFormSubmissions,
allowExternalEffects, allowedActions[]} — default ALL OFF. Destructive/irreversible
actions (payments, deletes, publishes, messages, account changes, permission
changes, external notifications) require explicit authorization and are recorded
as blocked when refused (reuse browser.blocked accounting + explorer DESTRUCTIVE
refusal recording). Forms creating persistent records submit only inside a
`permitWritesFor` window when authorized. Test data synthetic only.

## Integration seams (copy snapshotBridge wiring)
- QA: engineOptions flag `QASE_QA_FUNCTIONAL_TESTS` (default off) in
  server/qa/engine.js L127 area; attach after createQaBrowser (~L869);
  step hook via explorer onStep or the EXECUTORS loop seam (engine.js L803-809);
  dispose in the run finally.
- SQA: `QASE_SQA_FUNCTIONAL_TESTS` (default off), attach after createQaBrowser
  (~L200-210, sqa/engine.js), per-tool hook in sqa/tools.js run wrapper.
  NOTE: SQA is hard-wired `allowWrites: false` — functional tests under SQA are
  read-only-interaction bounded (hover/focus/keyboard/click on safe controls);
  form submissions remain off.
- Founder: `QASE_FOUNDER_FUNCTIONAL_TESTS` (default off), attach ~L232-242
  (founder/engine.js).
- Existing QA workflows, execution status rules, UI: UNCHANGED (opt-in only).

## Performance & reliability
Reuse browser/CDP sessions (no launches); stable Playwright locators from Phase 3
selectors (prefer high-reliability); no re-extraction while inventory valid;
sequential per page (no conflicting interactions); configurable timeouts/retry
limits; duration recording per step; no excessive screenshots/snapshots;
detached-reference cleanup.

## Acceptance criteria
- [ ] With flags off: zero behavioral difference in QA/SQA/Founder runs
      (regression: existing engine integration tests unchanged)
- [ ] With flag on: a full functional cycle runs against startQaLab and
      produces the execution report with matching counts
- [ ] Destructive control attempts recorded as blocked; no submits without
      authorization
- [ ] Individual step statuses preserved under partially completed runs
- [ ] SQA functional mode stays read-only (no write window ever)
- [ ] Existing finding publishing path used (no parallel pipeline)

## Tests
- `engine.test.js` (stubbed layers, count-consistency, status matrix),
  browser-gated `engine.browser.test.js` full cycle on startQaLab,
  regression on qa engine integration (sampled by name pattern; full file
  exceeds tool ceiling).
