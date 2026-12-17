# Edge DOM Orchestration — Architecture Audit and Module Readiness Assessment

PROMPT A · Stage 1 (ticket #24970). Branch MANOJ, HEAD 3e9cd96 (Phase 11 published).
This document is the §1/§2 architecture audit: the 20-point orchestration audit, the
11-module readiness matrix, the reuse map, incompatibility notes, and the two-stage
integration plan that the rest of Prompt A builds against.

---

## 1. Twenty-point orchestration audit

| # | Area | Status | Evidence (file:line) |
|---|------|--------|----------------------|
| 1 | Central orchestration controller | EXISTS | `server/domIntelligence/orchestration/manager.js` — wave-based run manager; `registry.js` (REGISTRY_VERSION '1.0.0') frozen module table; `planner.js` DAG + cycle detection; `orchestrationApi.js` REST + SSE. 114/114 tests. |
| 2 | Browser execution manager | EXISTS | `orchestration/browserAdapters.js` + `adapterRegistry.js` (ADAPTER_IDS incl. 'edge-playwright', 'chrome-cdp', 'safari-webdriver'); launch seam: `server/qa/browser.js` createQaBrowser → `localBrowserRegistry.js` (branded Edge at /workspace/.local-browsers/edge/…). |
| 3 | Chrome orchestration | EXISTS, untouched | Chrome flows via `server/qa/browser.js` engine 'chromium' + shared domIntelligence modules; no Edge-specific change permitted here. |
| 4 | Safari orchestration | EXISTS, untouched | Safari track: engine 'webkit' + `server/domPhaseExecution/` Safari track + safariChromeAdapters.js. |
| 5 | Edge connection | EXISTS, dual-path | (a) QA-run path: createQaBrowser('edge') via localBrowserRegistry (stable channel only); (b) phase-controller path: `server/edge/connectionConfig.js` + `channels.js` discoverEdgeChannels (stable/beta/dev/canary) + `edgeEnvironmentProbe.js`; (c) networkRuntime launches its OWN dedicated Edge (`server/qa/engine.js` gate QASE_NETWORK_RUNTIME_VALIDATION). |
| 6 | Edge DOM Inspection (module EDGE-02) | EXISTS | `server/edge/domInspection.js` + `domInspectionService.js` + `domInspectionApi.js` (route surface); 739-test edge suite incl. e2e browser tests. |
| 7 | Shadow DOM/frames (EDGE-03) | EXISTS | `server/edge/frameInspection.js`, `shadowDom.js` (frame/shadow walkers, elementLocator.js). |
| 8 | Snapshot/change detection (EDGE-04) | EXISTS | `server/edge/changeAnalysis.js` + snapshot engine (domSnapshot* in server/dom/ shared layer). |
| 9 | CSS/layout analysis (EDGE-05) | EXISTS | shared layout engine (server/dom/ layout suite, 162 tests) via Edge page. |
| 10 | Accessibility (EDGE-06) | EXISTS | server/qa/accessibility/ (269 tests) — engine-scoped, works on Edge pages. |
| 11 | Interaction testing (EDGE-07) | EXISTS | server/qa/ functional/interaction suites (199 functional tests) engine-scoped via Edge; gate QASE_EDGE_INTERACTION_ENABLED. |
| 12 | Dynamic DOM/animation (EDGE-08) | EXISTS | `server/edgeDyn/runner.js` + scope.js (55 tests), reuses the QA run browser; rerun API `edgeDyn/rerunApi.js`. |
| 13 | Network/runtime validation (EDGE-09) | EXISTS | `server/networkRuntime/` executionEngine, streamingMonitor, websocketMonitor, issueClassifier (149 tests); launches a dedicated Edge browser per run. |
| 14 | AI test generation (EDGE-10) | EXISTS | `server/qa/domTestGen/` edge track (Phase 11): edgeContext/edgeGeneration/edgeJobs/edgeValidation/edgeScenarios; 336 tests. Generated cases staged for QA review, never auto-executed. |
| 15 | Bug detection/evidence (EDGE-11) | EXISTS | `server/qa/bugDetection/` (101 tests): candidates, dedupe (Exact/Likely/Related), Option A review-only creation via `findingReview.js`. |
| 16 | Module registry / dependency management | EXISTS | orchestration registry.js MODULES (dependencies, optional, safeParallel, budget.timeoutMs, errorConfig.retryMax/backoff). Edge modules NOT yet registered there. |
| 17 | Job queues / scheduling | PARTIAL | domPhaseExecution has per-phase execution state; orchestration manager runs waves in-run; no shared cross-module Edge job queue (this is what Prompt A builds — a scheduler, not a second queue system). |
| 18 | Logging / retry / timeout / recovery | EXISTS | `orchestration/recovery.js` RETRY_POLICY (passiveMaxRetries 2, backoff 250ms, interactionMaxRetries 0, transient/permanent classification); edge errors.js categorized failure taxonomy; activityLog → runStore → SSE. |
| 19 | QA Run integration | EXISTS | POST /api/sessions → runStore; domModuleSelection (store.js) → domIntelligenceBridge; session findings candidates + artifacts (.qase/artifacts/&lt;runId&gt;/ ART-XXXXXXXX). |
| 20 | Reporting / dashboards | EXISTS | orchestrationReport.js (~16 sections), report.js run report, analyticsView + domAnalyticsApi; Phase 11 edgeTestGenDashboard.js (mounted inline only). |

### Module-id note
PROMPT A's EDGE-01..EDGE-11 map onto the shipped phase catalog ids `edge-dom-02..edge-dom-12`
(edge-dom-01 is the audit phase, edge-dom-13/14 the workflow/orchestration phases). The
orchestration registry uses the EDGE-01..EDGE-11 naming from Prompt A §3.1 and cross-references
the phase ids. `EDGE-01 Browser Connection` maps to `edge-dom-02` (Edge Browser Connection phase),
etc. — see the matrix below.

---

## 2. Module readiness matrix (EDGE-01..EDGE-11)

Classification vocabulary: Ready for Integration / Partially Implemented / Missing Dependencies /
Requires Fix / Not Available / Integration Validated.

| Module | Maps to | Classification | Implementation status | Service/API | Input | Output | Deps | Timeout | Retry | Evidence | Logging | Test coverage |
|--------|---------|----------------|----------------------|-------------|-------|--------|------|---------|-------|----------|---------|---------------|
| EDGE-01 Browser Connection | edge-dom-02 | **Ready for Integration** | Shipped: launch, channel discovery, health, capability probe | server/edge/connectionConfig.js, channels.js, availability.js; GET /api/edge/status, /api/edge/capabilities; POST /api/edge/connect|disconnect | env config, channel id | availability report (8 statuses), version, executablePath, evidenceTier | none | QASE_EDGE_LAUNCH_TIMEOUT_MS (connectionConfig) | n/a (connection is the primitive; failures surfaced honestly) | evidenceTier probes (executable_detected → automation_verified) | diagnosticLogs + audit | server/edge 739 incl. connectionPhase.test.js; availability statuses locked |
| EDGE-02 DOM Inspection | edge-dom-03 | **Ready for Integration** | Shipped | domInspectionService.js + domInspectionApi.js (REST) | page (Playwright Edge) | element inventory, attributes, ARIA, visibility, bounding boxes | EDGE-01 | module budgets in orchestration registry (once registered) | passive retry policy | inspection evidence refs | activityLog | domInspection*.test.js + e2e browser tests |
| EDGE-03 Shadow DOM/Frame | edge-dom-04 | **Ready for Integration** | Shipped | frameInspection.js + shadow walkers | page | shadow root/frame trees, per-root element lists | EDGE-01, EDGE-02 | as above | passive | per-root evidence | activityLog | frameInspection.edge.test.js, frameLifecycle.edge.test.js |
| EDGE-04 Snapshot/Change | edge-dom-05 | **Ready for Integration** | Shipped | changeAnalysis.js + shared snapshot engine | page (+ prior snapshot) | snapshots, diff reports | EDGE-01, EDGE-02 | as above | passive | snapshot artifacts (ART-) | activityLog | changeAnalysis.edge.test.js + shared snapshot suites |
| EDGE-05 CSS/Layout | edge-dom-06 | **Ready for Integration** | Shipped | shared layout engine on Edge page | page | layout/CSS defect findings | EDGE-01, EDGE-02 | as above | passive | computed-style evidence | activityLog | server/dom layout suite 162 |
| EDGE-06 Accessibility | edge-dom-07 | **Ready for Integration** | Shipped | server/qa/accessibility/ engine-scoped | page | WCAG findings | EDGE-01, EDGE-02 | as above | passive | a11y report evidence | activityLog | qa/accessibility 269 |
| EDGE-07 Interaction | edge-dom-08 | **Partially Implemented** | Shipped but page-mutating: functional/interaction suites operate on the live page — needs the page-interaction lock + never-auto-retry policy before orchestration | functional engine via QA run | page + test cases | interaction results | EDGE-01, EDGE-02 + approved cases | interaction budget | interactionMaxRetries 0 (recovery.js already enforces) | step logs, screenshots | activityLog | functional 199 |
| EDGE-08 Dynamic DOM/Animation | edge-dom-09 | **Ready for Integration** | Shipped | edgeDyn/runner.js reusing the shared run browser | page + monitor config | dynamic-change issues, animation diagnostics | EDGE-01, EDGE-02 | monitor window config | passive | dyn evidence + ART- artifacts | activityLog | edgeDyn 55 |
| EDGE-09 Network/Runtime | edge-dom-10 | **Partially Implemented** | Shipped, but launches a DEDICATED second Edge browser (engine.js) — orchestration requires attaching to the SHARED session's CDP (converging change, documented below) | networkRuntime executionEngine + monitors | page + CDP session | request/response issues, console/runtime errors | EDGE-01 only (per actual interface) | collection window | passive | network metadata evidence | activityLog | networkRuntime 149 |
| EDGE-10 AI Test Generation | edge-dom-11 | **Integration Validated** | Phase 11 shipped end-to-end (edgeJobs 11-state ladder, staging, QA review, duplicates, coverage; E2E on real branded Edge) | POST /api/test-cases/generate (track 'edge'); GET …/edge/:jobId | session Edge evidence (inspection/network data from prior modules) | staged cases (never executed); generation metrics | outputs of EDGE-02..09 (stored evidence) | QASE_DOMGEN_TIMEOUT_MS | job-level retry semantics | generation evidence refs | activityLog + job states | domTestGen 336 + edgeE2E 2 |
| EDGE-11 Bug Detection/Evidence | edge-dom-12 | **Partially Implemented** | Shipped (bugDetection 101, Option A review-only) but networkRuntime issues are NOT collected into bugDetection candidates (known gap; orchestration correlation closes it) | POST /api/sessions/:id/findings/:findingId/review; GET /api/findings/review-queue | validated findings + correlation groups | candidates, dedupe labels, confirmed bugs on approval | validated findings of EDGE-02..10 | bug-analysis budget | passive | bug evidence (screenshots/snapshots) | audit + activityLog | bugDetection 101 |

Readiness summary: 8 Ready for Integration, 3 Partially Implemented (EDGE-07 lock integration,
EDGE-09 shared-session convergence, EDGE-11 candidate-collection gap), 0 Missing Dependencies,
0 Requires Fix, 0 Not Available, 1 Integration Validated (EDGE-10).

---

## 3. Reuse map — extend, never duplicate

| Component | Reuse decision |
|-----------|----------------|
| orchestration/registry.js, planner.js, manager.js, recovery.js, evidence.js, findingCorrelation.js | REUSED as the pattern AND the runtime: Prompt A adds an Edge module table + Edge planner/controller alongside, reusing the same frozen metadata shapes, retry taxonomy, evidence manager, and correlation composition. No second orchestration system. |
| Browser launch | REUSED: createQaBrowser('edge') + localBrowserRegistry — the ONE shared Edge per execution; never a second browser. |
| Phase controller (domPhaseExecution) | PRESERVED: stays the developer phase-build/track surface; orchestration does not replace it. |
| Job/progress/SSE | REUSED: activityLog → runStore.addActivity → GET /api/sessions/:id/events SSE; orchestration states ride the same stream. No new transport. |
| AI infrastructure | REUSED: domTestGen's LLM seam (QASE_REASONER_* env, sanitization, prompt-version recording, timeouts/retries). No new AI stack. |
| Evidence | REUSED: orchestration/evidence.js manager over artifactStore (ART- ids, SHA-256 dedupe, 60-artifact/24MB caps). |
| Duplicate detection | REUSED: qa/findings.js fingerprints + bugDetection/duplicates.js + domTestGen/duplicates.js. No parallel dedupe. |
| Reporting | REUSED/EXTENDED: orchestrationReport.js conventions extended to the 22-section Edge consolidated report (Prompt A O8). |
| Chrome/Safari | UNTOUCHED by design: orchestration changes are Edge-track additive; shared files only gain additive constants. |

## 4. Incompatibility notes (documented before modifying)

1. **networkRuntime's dedicated browser**: `server/qa/engine.js` launches a second Edge for
   network/runtime validation. Orchestration (O3) instead attaches networkRuntime's monitors to
   the SHARED session's CDP session — the dedicated-browser path remains for standalone runs;
   the orchestrated path passes the shared page's CDP session in. engine.js is teammate-dirty:
   the adapter calls networkRuntime services directly, never engine cycles.
2. **Dual Edge connection paths**: QA-run path (stable-only localBrowserRegistry) vs
   phase-controller path (channels discovery). Orchestration uses channels/connectionConfig for
   identity and localBrowserRegistry/createQaBrowser for the actual launch seam — channel-aware
   resolution arrives in Phase 13 P2, outside Prompt A scope.
3. **EDGE-07 interaction is page-mutating**: requires the page-interaction lock (O3) and the
   interactionMaxRetries=0 policy (already in recovery.js) so irreversible actions are never
   auto-retried.
4. **EDGE-11 candidate gap**: networkRuntime nr- issues never reach bugDetection candidates;
   O6 correlation maps them in without altering nr- routes.
5. **Registry metadata is plan-time only**: orchestration/registry.js schemas are shallow
   descriptors; Prompt A O2 adds runtime-validated I/O contracts for the Edge track.
6. **Report sections**: orchestrationReport.js emits ~16 conditional sections vs the 22 required;
   O8 builds the Edge consolidated report to the 22-section contract without modifying the
   existing report (Chrome/Safari surface unchanged).

## 5. Two-stage implementation plan

**Stage 1 — integration readiness (O1, O2):** audit (this document) + drift-test cleanup; then
the Edge module registry, runtime-validated contracts, lifecycle, and DAG planner with
selective/conditional resolution. Gate: no full workflow execution until contracts, module
communication, and dependency validation pass (PROMPT A mandatory rule).

**Stage 2 — central orchestration (O3–O9):** shared session + page lock + 19-responsibility
controller; scheduler with sequential/parallel/hybrid/selective/conditional modes, timeouts,
retries, failure recovery, partial-result preservation; state tracking + persistence
(migration 084) + REST + SSE progress; correlation + AI orchestration intelligence + evidence
integration; QASE interface; 22-section consolidated reporting; integration matrix, real-Edge
E2E, validation report, selective publish.

## 6. Test-tree status after this ticket

- `server/domPhaseExecution/*.test.js`: **113/113** (phase-11 seed drift fixed at the source —
  api.test.js expectations now reflect edge-dom-11 Completed).
- `server/edge/initialization.test.js` + `phaseCatalog.edge.test.js`: **17/17** (truthful seed
  summary: phaseRegistration now reports seededCompleted=['edge-dom-11'] and allNotStarted=false;
  the nothing-auto-executes contract is preserved via EDGE-PHASE-002 which asserts every
  unseeded phase stays Not Started).
- `public/qaScopeCatalog.test.js` intentionally untouched (teammate's in-flight Phase 10 change).
- The catalog seed itself (edgePhaseCatalog.js) was NOT reverted — phase 11 is genuinely shipped
  work; initialization.js now validates the truthful state instead of an all-Not-Started lie.
