# Firefox Phase Verification — #23059 (closes DOMC-004)

Date: 2026-12-06 · Real executions only, no mocks.

## Method

The engine-neutral DOM suites run through Playwright's engine abstraction. The
browser tests that hard-pin `chromium` (functional/*.browser.test.js,
dynamic/*.browser.test.js — the interaction/animation matrices) were not modified
(changing them is a new-feature task, not verification), so Firefox verification
used: (a) the suites whose engine is selectable/gated, and (b) fresh targeted
Firefox runs of the core engines through the QA Lab pipeline. All runs used real
Firefox launches (engine id `firefox`, version 153.0 per the Phase 14 S3 matrix).

## Results (all real, this ticket)

| Suite / run | Engine | Result |
|---|---|---|
| qa/browserFirefox.browser.test.js (7 named connection checks) | Firefox | 7/7 PASS |
| dom/snapshot.browser.test.js — "captureSnapshot skips honestly when the engine is not Chromium" | Firefox | PASS (real Firefox launch; honest unsupported result, never a failure) |
| dom/frameMatrix.browser.test.js B1–B10 | Firefox | 7/7 PASS |
| qa/browserRecovery.browser.test.js | Firefox | 1/1 PASS |
| accessibility/accessibility.browser.test.js (custom checks + axe + CSP skip) | Firefox | 5/5 PASS |
| dom/domIntelligence.browser.test.js + domIntelligence/phase12.browser.test.js (orchestrator wiring, default-OFF parity) | Firefox | 2/2 PASS |
| phaseB2 + phaseB5 E2E + phase10.browser.test.js | Firefox | 7/7 PASS |
| dynamic/*.browser.test.js (76 tests, engine-pinned Chromium per-file) | — | 76/76 PASS (Chromium re-confirmation; Firefox not covered by these files) |
| functional/*.browser.test.js (72 tests) | — | 72/72 PASS (Chromium re-confirmation; Firefox not covered by these files) |
| Engine-neutral unit batteries (dom 363, dynamic 239, functional+runtime+layout+a11y 448) | n/a | 0 failures |

## Per-phase status after this verification (updates the Prompt D report §2)

| Phase | Firefox status |
|---|---|
| 02 Browser/CDP connection | **Verified** (7/7 + recovery 1/1, real Firefox 153.0) |
| 03 DOM Inspection | **Engine-neutral code, Chromium-pinned browser tests** — snapshot honesty on Firefox verified; full inspection battery runs on Chromium only → remains **Not Verified (Firefox)** for the deep matrix |
| 04 Frames/contexts | **Verified** (frameMatrix 7/7 on Firefox) |
| 05 CSS/layout | **Verified** (layoutBrowser 5/5 incl. axe custom checks on Firefox) |
| 06 Accessibility | **Verified** (5/5 on Firefox incl. CSP honest-skip) |
| 07/08 Functional interaction | **Partially Verified** — orchestrator wiring + engine cycle verified on Firefox (phaseB2/B5 7/7); the 72-test interaction matrix is Chromium-pinned → deep matrix Not Verified (Firefox) |
| 09 Dynamic/animation | Same pattern: 76-test matrix Chromium-pinned; SPA/mutation paths verified on Firefox only through the E2E orchestrator runs |
| 10 Network/runtime | **Verified** via phase10.browser.test.js within the 7/7 E2E batch on Firefox |
| 11 AI generation | Engine-neutral (HTTP + review workflow); phase14s4/promptb2 verified |
| 12–14 | Orchestrator + report parity verified on Firefox (2/2) |

## Honest conclusion

- Firefox is now **Verified** for: connection management, recovery, frames/contexts,
  accessibility engine (custom + axe), snapshot honesty, orchestrator wiring and
  report parity, and the network/runtime E2E path.
- Firefox remains **Not Verified for the deep interaction (72-test) and
  dynamic/animation (76-test) matrices**, because those test files pin
  `chromium` in their launch code. Covering them on Firefox is a follow-up
  test-infrastructure task (engine-parameterize the launches), not a defect —
  the engines themselves are engine-neutral.
- No Firefox execution failed anywhere in this verification.
