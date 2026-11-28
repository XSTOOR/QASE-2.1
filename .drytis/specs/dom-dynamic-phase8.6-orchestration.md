# Phase 8.6 — Orchestration, classification, history, evidence, integration, matrix

## Goal
The engine shell: runDynamicTests orchestrating 8.1–8.5, the 7-class
classification with severity/priority, the structured history (migration
048), evidence collection (snapshots at before/during/after stages,
screenshots, video only when the capability is verified), the opt-in
dynamicBridge wired into QA/SQA/Founder, the 29-scenario matrix and the
delivery report.

## Files to create / modify
- `server/dynamic/classify.js`: 7 classes — Expected Dynamic Change,
  Unexpected DOM Change, Animation Defect, Rendering Defect, Performance
  Observation, Informational, Inconclusive. Inputs per the spec's list
  (test step + expected result, mutations, snapshots, computed CSS,
  animation lifecycle, network, visibility/interaction state, route).
  Severity Critical/High/Medium/Low by impact (never by mutation count or
  duration) + priority. Only Verified classes produce findings.
- `server/dynamic/history.js` + CREATE `server/postgres/migrations/
  048_dynamic_events.sql`: `qa_dynamic_events` table, tenant-scoped
  (organization_id, project_id, run_id), columns per the Dynamic DOM and
  Animation History field table (+step_id, event_id unique, classification,
  severity, snapshot_ref, evidence_ref, animation_id/type/state, noise
  rules applied), FK qa_runs CASCADE, batch insert 500 ON CONFLICT DO
  NOTHING; runRepository persistDynamicEvents/listDynamicEvents. Local
  store via runStore.commit('dynamic-event', {checkpoint: true}).
- `server/dynamic/evidence.js`: screenshots on suspected defects only
  (before/during/after where the stage is known) via artifactStore.save →
  ART- ids, redacted; DOM snapshot refs via the snapshotEngine pair
  (before/after) and a mid-animation capture ONLY when a defect is
  suspected (configurable frequency — never per frame); video evidence:
  capability probe (recordVideo context option absent → recorded
  limitation 'video recording not supported in the QA browser path' —
  NEVER a fabricated claim). Reuse Phase 7 evidence redaction helpers.
- `server/dynamic/engine.js`: runDynamicTests({session, runStore, page,
  url, bridge, env, testCases, authorization, artifactStore, signal,
  options}) — settle → install recorder/spa watch → scope determination →
  components → mutations collection → animations → network correlation →
  rendering sampling → stuck states → classification → findings (via
  qa/findings.js candidate + fingerprint dedup, detector 'dynamic-engine')
  → history persistence → honest summary (statuses + counts + dropped/
  skipped reasons). Never throws into the run loop.
- `server/dynamic/dynamicBridge.js`: attachDynamicMonitor — the snapshot/
  functional bridge pattern (null when disabled, flags
  QASE_QA_DYNAMIC_TESTS / QASE_SQA_DYNAMIC_TESTS /
  QASE_FOUNDER_DYNAMIC_TESTS, default OFF, capture seam, dispose
  idempotent, fire-and-guarded). MODIFY the three engines (qa/sqa/founder)
  with the additive wiring (declare before try, attach after
  createQaBrowser, dispose in finally) — mirroring the exact existing
  functionalBridge lines.
- `server/dynamic/fixtures.js` + `server/dynamic/matrix.browser.test.js`:
  the 29 scenarios (per the prompt's list 1–29), incl. cleanup assertions
  (observers disconnected, listeners removed, CDP disabled) via
  instrumentation readback, sensitive-info protection, run association,
  and the regression scenario.
- Delivery report: `.drytis/reports/dom-dynamic-phase8-delivery.md`
  (implementation summary, test results, sample findings, known
  limitations — OCR absent, video absent, no Phases 5/6 engines, closed
  shadow roots/cross-origin frames inherited limits — file list,
  completion-criteria table).

## Acceptance criteria
- [ ] 29/29 matrix scenarios pass on real Chromium; failures drive engine
      fixes
- [ ] Flags-off regression: qa/sqa/founder/functional/dom suites green at
      pre-Phase-8 counts
- [ ] Migration 048 applies and persists tenant-scoped dynamic events
- [ ] Findings dedup across engines (same defect → one fingerprint)
- [ ] Expected dynamic behavior (spinner, carousel, live counter) produces
      NO findings; seeded defects DO
- [ ] Cleanup verified: after dispose, no observer/listener/CDP domain left
- [ ] Honest statuses incl. partially completed when sampling dropped
- [ ] Delivery report with every Phase 8 completion criterion addressed

## Edge cases
- Browser disconnect mid-monitoring → failed status with cause, never a
  crash into the run loop.
- Huge event history → cap + honest truncated count in the summary.
