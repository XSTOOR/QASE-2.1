# Phase 4.6 — 21-scenario validation matrix + delivery report

Branch: MANOJ. Proves the engine against the prompt's full validation list.

## Goal
All 21 scenarios from §7 as browser-gated integration tests (local fixture site, interaction-counter passive proof where applicable), plus the Phase 4 delivery report.

## Files
- NEW `server/dom/snapshotFixtures.js` — fixture pages/generators for the matrix: static page; page with a second navigable page; click-adds-element; click-removes-element; attribute/text mutation; class + computed style change; visibility/layout toggle; parent-child restructure; element relocation (move-not-add-remove); duplicate IDs + similar elements; SPA route change (JS history push); lazy content appearing on scroll-trigger or timer; iframe content change; shadow-root content change; timestamp/counter noise page; animation page; large DOM (5000+ nodes); CDP-failure simulation (page destroyed mid-capture).
- NEW `server/dom/snapshotMatrix.integration.test.js` — one test per scenario (1–21), each: capture initial (scenario baseline) → perform the scripted state change (via page.evaluate or Playwright actions on the fixture — these are TEST actions, allowed; the engine itself stays passive) → capture subsequent → compare → classify → assert the expected change categories, classifications, counts, associations (project/run/step), and storage.
  - Sensitive-value assertion (20): a password field on a fixture; assert the stored snapshot/diff never contains the value.
  - Workflow-functional assertion (21): run the existing dom unit + qa unit suites; baseline failure count unchanged.
  - Storage/cleanup validation (18): dedup, FIFO eviction, retention policy, failed-snapshot retention.
- NEW `/workspace/.drytis/specs/dom-snapshot-phase4-report.md` — delivery report: new/modified file list, test results, known limitations (SQA/Founder per-action capture limits, CSS/layout defect classification deferred to its own phase, compression scope, snapshot-version browser differences handled per capability check).

## Acceptance criteria
- [ ] All 21 scenarios have a passing test (or an honest environmental skip with reason).
- [ ] Move-detection scenario proves one moved change, not added+removed (scenario 10).
- [ ] Duplicate-ID scenario (11) never mis-merges similar elements.
- [ ] Noise scenarios (14) filter timestamp/animation changes with applied-rule recording while a real UI change on the same page still surfaces.
- [ ] No bug-report auto-creation in any scenario; no test auto-fail from a diff (15).
- [ ] Large DOM (16) within size limits or honest partial.
- [ ] Full regression: server suite at the pre-Phase-4 baseline (6 documented environmental failures only).
- [ ] Delivery report exists with file list, results, limitations, and the completion-criteria checklist.
- [ ] Live smoke: initial + action snapshot + diff on a real external page (meeting.drytis.dev precedent) completes with honest status.
