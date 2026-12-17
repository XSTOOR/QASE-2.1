# Edge DOM E2E — 14-Phase Architecture Audit (PROMPT B · Phase 1, #25015)

Ground truth from code inspection (not UI labels). Statuses: **Wired** (real
implementation + orchestration adapter), **Partial** (real code, honest gaps
recorded), **Missing** (no implementation). Every row cites files.

## Central orchestration seam — THE gap this phase closed

`server/app.js` (Edge orchestration block, ~line 1608) previously called
`createEdgeModuleAdapters({ services: {} })` — every module returned
`Not Supported` ("module … has no implementation wired"). The controller,
planner, shared session, page lock, state store, persistence (migration 084)
and REST/SSE surface were all real; only per-module execution bodies were
unwired.

**Fix (#25015):** new `server/edgeOrchestration/edgeModuleServices.js`
maps EDGE-01..EDGE-11 to the REAL entry points (below); `app.js` passes the
factory result into the adapters and controller. No new modules, no second
Edge app — the adapters, contracts, and module registry are unchanged.

Shared-session contract: the controller launches ONE branded Edge
(`edgeSession.js` launch via `createQaBrowser` engine 'edge'); page-changing
modules (EDGE-04, EDGE-07) run under the session's page lock
(`edgeModuleAdapters.runWithLockPolicy`); EDGE-07 uses the Phase 08
interaction run service's own session contract by design; EDGE-09 attaches
CDP from its own page on the shared browser.

## Phase matrix

| Phase | edge-dom id | Module | Entry point | Status |
|---|---|---|---|---|
| 01 | edge-dom-01 | (architecture/compat audit) | `domPhaseExecution/edgePhaseCatalog.js` + `edge/connectionConfig.js` + `edge/initialization.js` | **Wired** — EDGE-01 runs the 7-step real initialization (launch resolver, capability detection, cleanup verification) |
| 02 | edge-dom-02 | Browser Connection | `edge/launchResolver.js` `resolveAndLaunch`; channels `edge/channels.js`; CDP `edge/cdpSession.js` (probe + honest UNSUPPORTED) | **Wired** — resolves channel → registry executable → `QASE_EDGE_EXECUTABLE_PATH` → honest `edge_not_available`; never Chromium substitution |
| 03 | edge-dom-03 | DOM Inspection | `edge/domInspection.js` `runDomInspectionForEdge` (document probe → settle → shared extraction walk → redaction → 9-state visibility) | **Wired** via EDGE-02 |
| 04 | edge-dom-04 | Shadow DOM + Frames | `edge/phase4Inspection.js` `runEdgePhase4Inspection` (unified hierarchy + navigation/frame-lifecycle monitors) over `shadowInspection.js`/`frameInspection.js`/`unifiedHierarchy.js` | **Wired** via EDGE-03. **Honest limits:** closed shadow roots recorded `INACCESSIBLE_CLOSED_SHADOW_ROOT`, internals never accessed; cross-origin frames classified not traversed |
| 05 | edge-dom-05 | Snapshots + Change Detection | `edge/snapshotService.js` `createEdgeSnapshotService` (CDP DOMSnapshot primary, evaluate fallback) + `edge/snapshotCompare.js` `compareEdgeSnapshots` | **Wired** via EDGE-04 (initial + controlled-modification + compare, page lock held) |
| 06 | edge-dom-06 | CSS / Layout | `edge/phase6Inspection.js` `runEdgePhase6LayoutInspection` (reuses the Chrome layout engine verbatim, 19 rules; CLS session windows; responsive viewport cycle) | **Wired** via EDGE-05 |
| 07 | edge-dom-07 | Accessibility | `edge/phase7Inspection.js` `runEdgePhase7A11yInspection` (axe scan, keyboard evidence, CDP opportunistic; no conformance claim) | **Wired** via EDGE-06 |
| 08 | edge-dom-08 | Interaction Testing | `edge/interactionRunService.js` (bounded steps, classification, evidence pairs) | **Partial** — registry row readiness 'Partially Implemented' (lock integration, interactionMaxRetries=0); adapter runs it via `services.edgeInteractionRun` |
| 09 | edge-dom-09 | Dynamic DOM + Animation | `edgeDyn/runner.js` `runEdgeDynSuite` → `dynamic/engine.js` `runDynamicTests` (30+ modules) | **Wired** via EDGE-08 against the local fixture server |
| 10 | edge-dom-10 | Network + Runtime | `networkRuntime/executionEngine.js` `executeNetworkRuntimeValidation` (28-step cycle, 23 issue categories, CDP Log/Runtime/Network) | **Wired** via EDGE-09 (runtime-only mode on a dedicated page of the shared browser) |
| 11 | edge-dom-11 | AI Test Generation | `qa/domTestGen/edgeJobs.js` `startEdgeGeneration` → `edgeGeneration.js` hybrid rule+LLM pipeline | **Wired** via EDGE-10 (`services.domTestGen.edgeJobs`; model spend gated by the approval policy — never auto-executed) |
| 12 | edge-dom-12 | Bug Detection + Evidence | `domIntelligence/bugDetection.js` `runBugDetection` + `phaseOutputsFromSession` + `qa/bugDetection/edgeChannels.js` harvest | **Wired** via EDGE-11 (Option A: findings published, bug drafts routed to human review, zero auto-created bugs) |
| 13 | edge-dom-13 | QASE Workflow Integration | orchestration REST `/api/edge-orchestrations` + SSE on the existing run bus; findings ride the existing run store `commit('finding')` | **Wired** (backend). **Gap:** no `public/` UI consumes the orchestration API yet — backend-only REST |
| 14 | edge-dom-14 | Central Orchestration | `edgeOrchestration/` controller + planner + session + state store + repository (migration 084) | **Wired** — 13-state honest ladder, 14-status module vocabulary, retry, pre-blocked dependents, partial-result preservation |

## Duplicated functionality / design decisions (recorded, not duplicated)

- Two phase systems coexist by design: `domPhaseExecution/` (customer-facing
  14-phase execution, `/api/dom-phases/edge`) and `edgeOrchestration/` (PROMPT
  A module-level orchestration, `/api/edge-orchestrations`). PROMPT B's
  validation engine (Phase 2 ticket) validates through the orchestration
  surface; the phase catalog provides the phase-wise matrix vocabulary.
- `networkRuntime`'s QA-engine cycle launches a dedicated second Edge by
  design (#24926); the orchestration EDGE-09 adapter instead opens a page on
  the SHARED orchestration browser (recorded divergence, one lifecycle per
  orchestrated execution).
- `phase7Inspection`/`phase6Inspection` reuse the shared Chrome layout/axe
  engines verbatim — the Edge gap-fill pattern, not duplicated analyzers.

## Known honest limitations (never reported as inspected)

- Closed shadow DOM: boundaries recorded, internals never accessed.
- Cross-origin frames: classified, not traversed (no bypass).
- Safari: separate WebDriver architecture, unaffected by this change.
- `domPhaseExecution` has 3 pre-existing test failures from teammate drift
  (Phase 11 seeded Completed vs tests asserting all-Not-Started) — outside
  this ticket's scope; the orchestration surface is unaffected.
- Chrome/Brave/Opera and Safari paths untouched — this change only fills the
  Edge orchestration adapter seam.

## Verification

- `node --test "edgeOrchestration/*.test.js"` — 151 tests pass (144
  pre-existing + 7 new `edgeModuleServices.test.js`).
- App import (`import('./app.js')`) clean; boot never launches a browser.
- Real-Edge end-to-end execution of the wired modules is validated by the
  Phase 2 validation runner (ticket #25016), gated by `QASE_BROWSER_TESTS=1`.
