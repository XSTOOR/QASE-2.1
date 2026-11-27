# Phase 7.4 — Evidence Collection, Defect Reports & Duplicate Consolidation

## Goal
Requirement 13 (evidence) + Functional/Severity/Duplicate sections: capture
screenshot+DOM evidence on failures/unexpected results only, build severity-based
defect reports, consolidate duplicates without losing evidence.

## Files to create
- `server/functional/evidence.js` — `collectEvidence({page, bridge, scenario,
  execution, session, artifactStore})`: element/page screenshot via existing
  `browser.markedScreenshot` (bbox-highlighted), element descriptor, accessible
  name/role, current state, previous+current Phase 4 snapshots where the monitor
  is attached, console errors, network failures, page URL, viewport, test case/
  step ids, timestamp. Redaction: sensitive values scrubbed from DOM evidence
  (reuse properties.js redactAttributes; screenshots only of the element region
  for inputs). No screenshots for successful interactions.
- `server/functional/findings.js` — defect reports for VERIFIED defects only:
  {title, module/page, element reference (fingerprint + selector), severity AND
  priority, expected, actual, reproduction steps (from execution record),
  testCaseId, testStepId, evidence artifact ids, console/network errors,
  category 'functional'}. Not a new findings pipeline — converts to the EXISTING
  candidate() shape and publishes through qa/triage + engine publishing path
  (dedup + merge reuse `server/qa/findings.js` fingerprint()/mergeCandidates()
  patterns: fingerprint = sha256 over [category, element fingerprint hash,
  pageUrl, scenarioId/interactionType, failure description]).
- Duplicate consolidation: repeated occurrences merge (worst severity, union of
  evidence/scenario ids, first artifact kept) — different underlying defects on
  the same element do NOT merge (distinct failure description → distinct
  fingerprint). Cross-run recurrence tracked via fingerprint match against
  prior run findings (status open/unresolved surfaced).

## Acceptance criteria
- [ ] Failed steps have evidence (screenshot artifact id + DOM record + state);
      passed steps have none
- [ ] Sensitive input values absent from all evidence (DOM record redaction +
      no full-page screenshot of password fields)
- [ ] Two executions of the same defect on the same element → ONE finding with
      merged evidence; two different failures on the same element → TWO findings
- [ ] Recurring defect across runs references the prior finding (unresolved
      status surfaced)
- [ ] Only verified defects create findings; potential/inconclusive remain
      observations with evidence
- [ ] Finding payload carries severity AND priority, module, element name/type,
      steps, expected/actual, evidence ids — the full Requirement-14 table

## Tests
- `evidence.test.js` (stubbed artifactStore + redaction assertions),
  `findings.test.js` (fingerprint dedup matrix, merge rules, cross-run
  recurrence), one browser-gated end-to-end failure→evidence→finding test.
