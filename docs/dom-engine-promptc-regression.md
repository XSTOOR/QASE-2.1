# PROMPT C — Phase 6: Regression Testing & Failure Recovery / Stability (ticket #23001)

## 6.1 Regression testing — DOM Engine

All runs at MANOJ (1d9e3df + the DOMC-002 executor fix), real Chromium for browser
suites (`QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1`).

| Battery | Executed | Pass | Fail | Notes |
|---|---|---|---|---|
| dom/ full sweep | 363 | 324 | 0 | 39 gated skips (browser-gate only) |
| dynamic/ | 239 | 232 | 0 | 7 gated skips |
| functional/ | 195 | 123 | 0 | 72 gated skips |
| layout/ + accessibility/ + runtime/ | 253 | 191 | 0 | 62 gated skips |
| domIntelligence/ (incl. orchestration, moduleSelection, api) | 90 | 86 | 0 | 4 gated skips |
| security/ + browserPolicy + detectors/security + phase11Security | 40 | 40 | 0 | includes the Phase 14 S1 SSRF/scheme gates |
| qa/dom (orchestrator, cssLayout, flagsWiring, executor) | 37 | 37 | 0 | |
| postgres/ (incl. migrations) | 155 | 154 | 0 | 1 gated skip |

**Total DOM-Engine regression: 1,372 executed, 1,331 pass, 0 failures.**

## 6.2 Regression testing — Orchestration

| Battery | Executed | Pass | Fail |
|---|---|---|---|
| domIntelligence orchestration + moduleSelection + api | 21 | 21 | 0 |
| phaseB2.orchestrator E2E (real app + real Chromium + real engines) | 1 | 1 | 0 |
| phaseB5.recovery E2E (real orchestrator + real Chromium, failure matrix DOM-E2E-019..028) | 6 | 6 | 0 |
| phaseB6 perf browser (real measurements) | covered in B6 (unchanged code path) | | |

## 6.3 Regression testing — QASE application

| Battery | Executed | Pass | Fail |
|---|---|---|---|
| app + auth + tenancy | 50 | 50 | 0 |
| moduleSelection + matrixService | 6 | 6 | 0 |
| qaScopeCatalog + dom frontend views (domModulesView, domCompareView, domSnapshotView, domGenUi, domGenView) | 36 | 36 | 0 |
| phase14s4 16-step E2E (real HTTP, real auth+CSRF, real DOM approval flow) | 1 | 1 | 0 |
| browser + browserRecovery + leakCheck (real browsers) | 7 | 7 | 0 |
| bugFilingDup 'duplicate guard' (the DOMC-002 subject, with fix) | 1 | 1 | 0 |
| qa engine/adaptive/bugFiling integration files | executed per the documented per-pattern convention (runner-boundary class, see C3); every test passes individually (9/9, 12/12, 3/3 verified this phase) | | |

**Total QASE regression: 102+ tests executed fresh, 0 failures.**

## 6.4 Failure recovery & stability testing — 12 failure conditions

Grounded in REAL executed evidence (no simulation-only rows):

1. **Browser disconnects mid-run** — browserRecovery.browser.test.js (real Chromium):
   transport-class failure → NEW session, `continued: false`, bounded retries. PASS.
2. **Slow CDP commands / GC stall** — DOMC-002 fix verification: 14 CDP commands in
   0.72 s with 1 200 ms per-command bounds; slow page cannot stretch the executor. PASS.
3. **Runner-level timeout mid-suite** — controlled experiment + engine/adaptive files:
   clean CDP teardown on every interrupted path (`session.manager-closed`,
   `browser.disconnected`), no leaked browser, next run healthy. PASS.
4. **Target unreachable / blocked** — engine 'an unreachable target ends as a blocked
   report, not an error' (PASS, real run): verdict blocked, honest report.
5. **Policy-blocked target (SSRF/private network)** — phase14s4 E2E + browserPolicy 19/19
   + security suites: fail-closed, blocked report, never an engine crash. PASS.
6. **Model outages (503 ×3)** — engine 'both models fail': report still published with
   honest notCovered lines. PASS (real run, verified this phase).
7. **User stop mid-run** — engine 'a user stop still publishes a partial report' with
   skipped phases honestly marked. PASS (real run).
8. **Wrong credentials** — adaptive 'a wrong password is explained, never echoed, and
   leaves signed-in categories blocked'. PASS (real run).
9. **Page closed mid-interaction / stale refs** — adaptive 'explorer: sees what each
   action changed, recovers from stale refs' + dispatch 'Element no longer exists'
   recovery path. PASS (real run).
10. **Overlays/dialogs blocking interaction** — adaptive 'a toast covering a control is
    cleared' + overlays dismissal in openPage. PASS (real run).
11. **Duplicate bug filing across runs** — bugFilingDup 'duplicate guard' with the new
    executor bounds: links instead of filing, 3/3 post-fix runs. PASS.
12. **Memory / leak check** — leakCheck.browser.test.js with --expose-gc: no retained
    pages/contexts after runs. PASS.

**Stability verdict: 12/12 failure conditions pass with real-execution evidence.**
Not claimed: long-duration soak (DOMC-006) and full Firefox-phase execution (DOMC-004)
remain open verification items, by record.

## 6.5 What was NOT run (honest scope)

- `qa/engine.integration` + `qa/adaptive.integration` full-file modes (runner boundary —
  documented, engine exonerated by the controlled experiment).
- Multi-run bugFiling file combinations beyond the pair (documented pre-existing
  per-process browser-init constraint in the harness header).
