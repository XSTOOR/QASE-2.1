# Phase 7.3 — Result Validation, Non-Responsive Detection & Test Data

## Goal
Compare actual behavior against expected (Requirement 9), detect non-responsive
elements (Requirement 10), and generate safe synthetic test data (Test Data
Management section).

## Files to create
- `server/functional/oracles.js` — validation channels per interaction:
  DOM state change (via Phase 3 re-inspection + Phase 4 snapshot comparison),
  URL/navigation change (with pushState vs real navigation distinguished),
  aria state change (expanded/checked/selected), content change (text diff),
  console errors during interaction, focus movement, form validation messages
  (browser-native AND custom, never conflated). Expected results come from
  QASE test cases / plan items / step descriptions where available; unknown
  expectation → inconclusive (requiresValidation), never pass/fail.
- `server/functional/validation.js` — `validateStep(scenario, execution, oracles)`:
  emits {expected, actual, status: passed|failed|blocked|skipped|inconclusive,
  evidence refs, errorDetails, duration, timestamp}. Passed ONLY when expected
  behavior was verified. A dispatched-but-unchanged click is failed
  (non-responsive) OR inconclusive when no expectation existed — the
  dispatched/observable/functional three-way distinction from Requirement 10.
- `server/functional/forms.js` — form validation testing (Requirement 8):
  empty required fields, invalid email/numeric/formats, min/max length and
  value bounds, valid synthetic input, missing required selections; verifies
  error messages appear, are field-associated (aria-describedby/label),
  invalid forms blocked from submitting, valid forms produce expected result.
  Uses synthetic data ONLY; submissions gated by authorization (default:
  validation-only, no submit without window). Distinguishes native constraint
  validation from custom JS validation.
- `server/functional/testdata.js` — synthetic data generators per input type
  and constraints (valid + invalid variants; pattern-aware). Never real
  personal/financial/confidential data; generated values recorded per
  execution association; password-type always generated, never read.
- `server/functional/classification.js` — finding classification (Functional
  Finding Classification section): verified_functional_defect /
  potential_functional_defect / environment_issue / expected_behavior /
  informational / inconclusive + severity assignment (critical/high/medium/low
  by workflow impact, never by element tag or error-message presence alone).
  Only verified defects become findings; potential/informational/environment/
  inconclusive stay observations.

## Acceptance criteria
- [ ] Working button + known expectation → passed with evidence of the actual
      state change
- [ ] No-op button with expectation → failed non-responsive (dispatched, no
      observable change)
- [ ] No-op button without expectation → inconclusive, never failed
- [ ] Broken link (empty/invalid href) → failed with navigation oracle
- [ ] Valid email accepted + invalid rejected with field-associated message
      → form validation verified as passed
- [ ] Invalid forms blocked from submission; valid forms validated only when
      an authorized window exists, otherwise skipped-with-reason
- [ ] Synthetic data matches field types/constraints; no real or sensitive
      values anywhere
- [ ] Classification maps correctly: verified defect vs potential vs
      environment (network-failure scenario → environment_issue, not defect)
- [ ] Severity assigned by impact description, not element type

## Tests
- Unit suites for oracles (stubbed executions), validation, forms, testdata,
  classification; browser-gated form validation tests on a fixture form with
  seeded validation behavior.
