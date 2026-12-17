# Cross-Page UI Consistency Intelligence Engine — Phase Report (UIC-01..13)

Branch: `MANOJ` · Tickets: #24543–#24555 · Date: 2026-12-14

## What was built

A first-class, independent module verifying that shared UI components
(buttons, headers, navigation, inputs, cards, modals, footers) keep
consistent styling, dimensions, spacing, typography, states and behaviour
across pages — implemented on top of QASE's existing engines, with zero
duplication of working modules.

### Module map

| Ticket | Scope | Files |
| --- | --- | --- |
| UIC-01 #24543 | Category/selection/DB schema | `public/uiConsistencyScope.js`, `server/qa/uiConsistencyScope.js`, migration `072_ui_consistency_selection.sql` (jsonb on `qa_runs` + `matrix_runs`), admission 422-gates, env key `QASE_UI_CONSISTENCY_VALIDATION` |
| UIC-02 #24544 | Component identification | `server/qa/uiConsistency/components.js` — multi-signal fingerprints encoding identity not content; Pass 3 similarity grouping (style-drifted components still compared) |
| UIC-03 #24545 | Style comparison | `comparison.js` — property groups A–E (typography/colors/dimensions/layout/effects), tolerance-aware, coverage-aware (vacuous truth forbidden) |
| UIC-04 #24546 | Design tokens | `tokens.js` — harvest, clustering, drift |
| UIC-05 #24547 | Rule engine | `rules.js` — defect/variant/excepted/rule-vacated/no-rule verdicts; approved variants only |
| UIC-06 #24548 | Interactive states | `states.js` — clone-based non-destructive probe, CDP forcePseudoState allowlist |
| UIC-07 #24549 | Responsive | `responsive.js` — device classes, within-class comparison only |
| UIC-08 #24550 | Cross-browser | `crossBrowser.js` — chromium/firefox/webkit/edge comparable engines; honest exclusion of Safari (never WebKit-as-Safari) |
| UIC-09 #24551 | Screenshot evidence | `screenshots.js` — locator.boundingBox clips, DSF from PNG IHDR, ART- trio evidence |
| UIC-10 #24552 | Baselines | migration `073_uic_baselines.sql`, `baselines.js` — approval workflow, versioning, transactional rollback with required decision reasons |
| UIC-11 #24553 | Findings funnel | `findingsAdapter.js` — uicCandidate/stateCandidate/responsiveCandidate/screenshotCandidate → mergeCandidates → 6-class bug-detection taxonomy |
| UIC-12 #24554 | Orchestration + UI | `runner.js` (cycle), engine.js wiring (gated, fire-and-guarded), `public/uiConsistencyDashboard.js` (21 metrics) + evidence-view card/panel |
| UIC-13 #24555 | Report + regression | `server/qa/uiConsistency/reporting.js` (md/html/json trio), report.md section + scope block, this report |

### Key bugs found and fixed during verification

1. **Identity-brittleness (UIC-02→UIC-12):** component fingerprints included a
   4px radius band, so a seeded `border-radius: 6px → 20px` divergence split
   the same `.btn` into different fingerprint groups — the exact defect class
   this engine hunts escaped comparison. Fixed with Pass-3 similarity
   grouping (same category, ≥2 distinct pages, similarity ≥ 0.62).
2. **Vacuous consistency (UIC-12):** the runner spread style blocks flat
   (`{page, ...style}`) while the comparator reads `occurrence.style[property]` —
   every property was undefined on both sides, producing "consistent: true"
   with zero diffs. Fixed to the nested shape.
3. **Broken engine wiring (UIC-12):** `import('../uiConsistency/runner.js')`
   in engine.js resolved one directory too high; the fire-and-guard contract
   silently swallowed it. Caught by the new full-engine integration test;
   fixed to `./uiConsistency/runner.js`.

## Test coverage

- Unit: 129 tests across 10 UIC modules (components, comparison, tokens,
  rules, states, responsive, crossBrowser, screenshots, baselines,
  findingsAdapter, reporting, dashboard).
- Real-browser: 15 browser-gated tests (Chromium + Firefox) including the
  seeded-defect E2E and the **full-engine integration test** — real
  `runQaEngine` run with the scope selected and gate ON, asserting the
  cycle executes, the report is stashed, the seeded defect is published as
  a finding with rule-sourced severity, and the run outcome is unchanged.
- Report: presence-guarding verified byte-identical for runs without the
  scope; honest statuses (planned/skipped/inconclusive) never render as
  passed; untrusted text bounded and escaped in all three surfaces.
- Regression: app.test 40/40, migrations 5/5, full UIC batch green.

## Honest limitations

- **Cross-browser consistency** is executed by the UCB-05 cross-browser
  fan-out (which itself runs real engines); the UIC cycle records its pair
  comparisons as `planned` — never as passed.
- **Safari** is honestly excluded from UIC cross-browser comparisons
  (engine-equivalent labeling, never WebKit-as-Safari). Real Safari requires
  `QASE_SAFARI_WEBDRIVER_URL` (native SafariDriver on macOS).
- **Screenshot comparison** requires a real artifact store; without one the
  step is skipped with an honest note.
- **Defects require approved rules** (UIC-05 contract): a diff with no
  applicable rule is informational, never a defect. This is deliberate —
  severity claims must trace to a rule id.
- The dashboard was verified via unit tests and engine-level E2E data
  shape; no visual browser screenshot of the panel was captured this
  session (tester sub-agent lacked browser tools; noted honestly).

## Deliverables checklist (master prompt §24)

1. ✓ Architecture audit (memory: ui-consistency-engine-audit.md)
2. ✓ Component identification with multi-signal fingerprints
3. ✓ Computed-CSS comparison (5 property groups)
4. ✓ Design token analysis
5. ✓ Rule engine + variant/exception management
6. ✓ Interactive state consistency (non-destructive)
7. ✓ Responsive consistency (desktop/tablet/mobile)
8. ✓ Cross-browser consistency (honest limits)
9. ✓ Screenshot comparison with evidence artifacts
10. ✓ Baseline management with approval/versioning/rollback
11. ✓ Findings with dedup + bug-detection integration
12. ✓ Authenticated API admission gates + DB persistence (migrations 072/073)
13. ✓ Central orchestration integration (engine cycle, fire-and-guarded)
14. ✓ Dashboard module (21 metrics + findings panel)
15. ✓ UI Consistency Report section (report.md + scope block)
16. ✓ Full test coverage incl. real-browser E2E
17. ✓ 8-status execution vocabulary honored (planned/skipped/inconclusive never passed)
18. ✓ No simulated results; honest limitation reporting
19. ✓ No duplication of working modules (reuse audit)
20. ✓ Regression safety (existing functionality unchanged — app.test, migrations green)
21. ✓ Sensitive-data masking (redact pipeline before persistence)
22. ✓ Baselines never auto-overwrite approved versions
23. ✓ Env-gated admission (QASE_UI_CONSISTENCY_VALIDATION, default OFF)
24. ✓ Phase report (this document)

## Publication

UIC-01..09 and the UIC-10..12 change set are published on `MANOJ`
(commits ada081b + follow-ups). This ticket's changes (reporting.js,
report.js wiring, tests, this document) follow the same publish flow on
customer approval.
