# Phase 7.6 — 29-Scenario Validation Matrix, Fixtures & Delivery Report

## Goal
The Phase 7 validation matrix (29 scenarios from the Testing and Validation
Requirements section) run against a real Chromium via startQaLab + a new
`server/functional/fixtures.js` covering scenarios the lab lacks.

## Fixtures to create (server/functional/fixtures.js)
- working button (state change), no-response button (handler does nothing),
  wrong-action button (clicks B, C changes)
- internal link, external link (simulated), missing-href nav-intent link,
  broken destination link
- text/email/number inputs; required fields; dropdown; checkbox; radio group
- form with native + custom validation (field-associated messages)
- disabled/enabled toggles; hover menu; keyboard nav page; focus/blur targets
- tabs; nav menu; dynamically rendered controls (timer-injected)
- detach-after-update control; SPA pushState page; slow-loading page (delayed
  response); network-failure resource; duplicate ids/selectors page
- destructive-labeled control (delete/publish/pay words — must be refused)
- duplicate-finding scenario (same defect twice, different defect same element)

## The 29 scenarios
1 button click works · 2 button no observable response · 3 button wrong action ·
4 internal link · 5 external link · 6 invalid destination link · 7 text input ·
8 invalid+valid email · 9 required fields · 10 dropdown selection · 11 checkbox
check/uncheck · 12 radio group · 13 form validation messages · 14 disabled/
enabled controls · 15 hover · 16 keyboard navigation · 17 focus/blur · 18 tabs
and menus · 19 dynamically rendered controls · 20 detached after DOM update ·
21 SPA navigation · 22 slow page + network failure · 23 browser disconnect/
timeout (session destroy mid-step) · 24 duplicate element selectors · 25
duplicate functional findings consolidated · 26 safe test data handling · 27
destructive authorization checks · 28 evidence collection + case/run
association · 29 regression: existing QASE functionality unaffected (qa engine
integration sampled).

Every scenario asserts outcome VALIDATION (observable state), not just
Playwright non-throwing. Engine passivity invariant where required: the QA
fixture interaction counter stays 0 for inspection-only scenarios.

## Delivery report
`/workspace/.drytis/reports/dom-functional-phase7-delivery.md` with:
implementation summary, test execution results, sample functional test reports,
known limitations (no drag-and-drop, no native app/mobile device input,
closed shadow roots and cross-origin frames out of scope from Phase 3, no
Phase 5/6 engines exist to integrate — documented deviation), newly created/
modified file list, and confirmation against EVERY Phase 7 completion criterion.

## Acceptance criteria
- [ ] 29/29 scenarios pass on real Chromium
- [ ] Matrix failures drive real engine fixes (any bug found is fixed, matrix
      re-run)
- [ ] Regression: dom + qa + functional suites green; existing integration
      tests sampled pass
- [ ] Delivery report delivered with all sections + completion criteria table
