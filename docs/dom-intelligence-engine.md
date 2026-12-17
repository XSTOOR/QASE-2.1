# DOM Intelligence Engine

One integrated, centrally orchestrated set of DOM-aware analysis phases inside QASE. The QA / SQA / Founder engines run exactly as before; every DOM Intelligence module is **opt-in per phase flag, default OFF** — with all flags off, runs, reports, and findings are byte-identical to today's.

## Architecture

```
QA / SQA / Founder engine
   │  (unchanged stage flow)
   ├── existing per-phase bridges:  snapshot · functional · dynamic · runtime · layout · a11y
   │        every cycle unchanged, fire-and-guarded, additive only
   │
   └── attachDomIntelligenceMonitor (server/domIntelligence/domIntelligenceBridge.js)
            │  translates each phase report → canonical module outcome
            ▼
        createDomOrchestrator (server/domIntelligence/orchestration/manager.js)
            registry · config · planner · context · events · data ·
            aggregate · recovery · evidence · performance
            │  finish() → session.domIntelligence (aggregate)
            ▼
        report section (server/domIntelligence/reporting.js)
            report.md (qa/sqa/founder) · report.pdf (buildReportHtml)
            coverage option 'DOM Intelligence' (public/qaScopeCatalog.js)
            + bug detection (server/domIntelligence/bugDetection.js, #22037)
```

## Module registry (orchestration/registry.js)

| Module | Phase | Flags (per mode) | Bridge |
|---|---|---|---|
| inspection | 3 | `QASE_{QA,SQA,FOUNDER}_DOM_INSPECTION` | — (engines run their own inspection pass) |
| snapshot | 4 | `QASE_{QA,SQA,FOUNDER}_DOM_SNAPSHOTS` | `attachSnapshotMonitor` |
| layout | 5 | `QASE_{QA,SQA,FOUNDER}_LAYOUT_ANALYSIS` | `attachLayoutMonitor` |
| accessibility | 6 | `QASE_{QA,SQA,FOUNDER}_ACCESSIBILITY_ANALYSIS` | `attachAccessibilityMonitor` |
| functional | 7 | `QASE_{QA,SQA,FOUNDER}_FUNCTIONAL_TESTS` | `attachFunctionalMonitor` |
| dynamic | 8 | `QASE_{QA,SQA,FOUNDER}_DYNAMIC_TESTS` | `attachDynamicMonitor` |
| runtime | 9 | `QASE_{QA,SQA,FOUNDER}_RUNTIME_DIAGNOSTICS` | `attachRuntimeMonitor` |
| scenario-generation | 10 (qa only) | `QASE_TEST_CASE_AUTOGEN` | — (serviceFactory 'report' event) |
| bug-detection | 11 | `QASE_BUG_DETECTION` (qa) | — (serviceFactory 'report' event) |

Central control: `QASE_DOM_ENGINE=true` + `QASE_DOM_ENGINE_MODULES=layout,accessibility` (comma-separated; unknown ids are reported, never guessed). Per-module budgets override: `QASE_DOM_<MODULEID>_<BUDGETKEY>`.

Precedence per module: explicit `flag=false` wins over everything → coverage selection → central list (needs master) → per-phase flag `true` → default OFF.

## What the orchestrator adds

- **One aggregate** per run: `session.domIntelligence` — per-module status (`completed` / `partially completed` / `failed` / `skipped` / `cancelled`), checks, findings, honest not-reached reasons, deduped findings via the shared `mergeCandidates` fingerprint, evidence ids, performance summary (per-module wall time, memory deltas, bottleneck and pressure notes).
- **Event bus** (bounded ring, 2000 events, dropped counted honestly) — `execution.module.started/completed/failed/skipped`, `dom.inspection.*`, `finding.detected`, `evidence.saved`, etc.
- **Shared data manager**: one DOM extraction per kind per navigation (generation-bumped), TTL freshness, credential-shaped keys redacted.
- **Evidence manager**: per-execution artifact budget (60 artifacts / 24 MB), SHA-256 dedupe, finding association on the EXISTING artifact store.
- **Recovery policy**: passive modules retry transient errors up to 2× with backoff; interaction modules (functional, dynamic) never retry. A module failure isolates — the run continues, dependents become skipped-with-reason.
- **Plan validation**: waves (passive concurrent, interaction serial), dependency cascade, budget provenance.

## Report section

`domIntelligenceMarkdown` / `domIntelligenceHtml` render from the recorded aggregate only — nothing inferred. Sections appear in:

- QA `report.md` (`server/report.js`) — after Recommendations
- SQA markdown (`server/sqa/report.js`) — after Not covered
- Founder markdown (`server/founder/report.js`) — after Not covered
- `report.pdf` (`server/reportPdf.js`, QA body)

Absent stash → no section → reports unchanged.

The scope catalog gains a `DOM Intelligence` option (uiux group) so owners can select DOM-focused coverage in the launcher; it is a coverage-selection alias, never a silent module enabler.

## Honest limitations (recorded in the aggregate, not hidden)

- Non-Chromium engines: CDP-dependent capabilities (snapshot CDP fast-path, CDP CSS, CDP Animation) are honestly skipped; in-page analyses still run.
- Interaction modules (functional/dynamic) require their inspection dependency flag — the planner marks them skipped-with-reason when inspection is off, even though the phase engines run their own inspection internally; the aggregate records the plan truth.
- Video recording of DOM runs: not supported.
- Bug detection never auto-marks anything fixed: created bugs are always `open` with evidence refs.

## Tests

- `server/domIntelligence/domIntelligenceBridge.test.js` — wiring contract: default OFF byte-identical, phaseCompleted/finish lifecycle, escaping, honest failure, unknown-module rejection, non-enabled module ignored.
- `server/domIntelligence/phase12.browser.test.js` (gated: `QASE_RUN_BROWSER_TESTS=1`) — E2E on real Chromium: real layout + a11y bridges → orchestrator → aggregate → report rendering; default-OFF negative test.
- `server/domIntelligence/orchestration/orchestration.test.js` — registry/config/planner/context/events/data/aggregate/recovery/evidence/performance/manager (26 tests).
- `server/domIntelligence/bugDetection*.test.js` — Phase 11 consolidation (#22037).

Run: `NODE_ENV=test node --test server/domIntelligence/*.test.js`
Browser: `NODE_ENV=test QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1 node --test server/domIntelligence/phase12.browser.test.js`
