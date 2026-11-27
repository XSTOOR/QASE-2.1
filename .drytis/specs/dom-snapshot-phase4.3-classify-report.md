# Phase 4.3 — Change classification + structured DOM difference reports

Branch: MANOJ. Consumes Phase 4.2 change records.

## Goal
Expected/unexpected/informational/uncertain classification grounded in test-step context, plus the full DOM difference report from the prompt's field table — never auto-marking a diff as a bug.

## Files
- NEW `server/dom/classify.js` — `classifyChanges(changes, context)` where context = { testStep description, action performed, expected result, actual result, previous/current snapshot meta, known dynamic content (noise rules + explicit config), applicationState }:
  - **Expected**: a step-relevant change consistent with the action — e.g. action `click #submit` + the submit button's enclosing form/region changes; navigation action + document replacement recorded at the same step. Requires an evidence rule firing; recorded with the rule.
  - **Unexpected**: change inconsistent with the step (e.g. elements removed/hidden in unrelated regions; expected text changed without a matching action; broken navigation — link href changed to empty).
  - **Informational**: routine dynamic updates passing a noise rule at classify time (not filtered) — tracked, not defect-shaped (e.g. new session-id attribute, counter increment).
  - **Uncertain**: no rule fires with sufficient evidence — the DEFAULT, never guessed. Preserved as observation for review (prompt: "When classification is uncertain, preserve it").
  - Rules are data-driven and recorded per change: `{ id, evidence, reason }`. Never auto-report expected without evidence; never auto-fail a test on a diff.
- NEW `server/dom/diffReport.js` — `buildDiffReport(comparison, context)`:
  - Top-level report: every field from the prompt's table — projectId, runId, pageUrl, testStep, previousSnapshotId, currentSnapshotId, timestamp, counts for added/removed/modified/moved, attribute/text/style/visibility change counts, expected/unexpected/informational/uncertain counts, comparisonStatus (completed / 'partially completed' / failed / skipped).
  - Per-change detail: fingerprint, category, previous state, current state, changed properties, css selector/xpath (Phase 3 selectors where the element is inventory-matched), parent reference, timestamp, related test step, classification + reason, matching confidence.
  - Human-readable summary lines per category for QA engineers (not raw JSON dumps).
- NEW `server/dom/classify.test.js`, `diffReport.test.js` — unit tests: click-then-form-change → expected; unrelated-region removal → unexpected; noise-shaped but unfiltered → informational; ambiguous → uncertain; report field completeness against the table.

## Acceptance criteria
- [ ] All four classifications produced and distinct, with per-change reason + evidence rule.
- [ ] Uncertain is the default when evidence is insufficient — never a guess.
- [ ] Report contains every field in the prompt's field table, machine-checkable (a test enumerates them).
- [ ] No classification marks a test failed or creates a bug report (classification is observation-only in this phase).
- [ ] Sensitive values in previous/current state redacted.

## Edge cases
- Multiple changes from one action (form submit → many modified) → classified per change, grouped in the report summary.
- Step context missing (checkpoint snapshot without a step) → all changes default to uncertain unless a noise rule fires.
- Repeated identical unexpected change across steps → same fingerprint recorded per report; NO duplicate bug-report trigger (integration with findings is Phase 4.5's job, with the findings.js fingerprint precedent).
