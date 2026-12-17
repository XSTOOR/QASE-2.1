# Prompt B — Phase B1 Pre-Testing Codebase & Integration Audit

Date: 2026-12-05 · Base: MANOJ @ 15c30fd + uncommitted Prompt A (A1/A2) work
Ticket: #22980 · Read-only — no code changed in this phase.

## 1. Architecture inspected

- Express 5 backend (`server/app.js`, ~2.8k lines, ~89 inline routes), vanilla-ES-module
  frontend (`public/app.js`, hash routing), PostgreSQL via `pg`, 57 migrations
  (046–057 DOM-engine related).
- Three engine modes — `server/qa/engine.js`, `server/sqa/engine.js`,
  `server/founder/engine.js` — each attach the DOM Intelligence bridge
  (`domIntelligence/domIntelligenceBridge.js`) with the user's module selection
  mapped from the session (`domModuleCoverageFrom(session)`, Prompt A A2).

## 2. Central DOM Engine Orchestrator — verified

`server/domIntelligence/orchestration/manager.js`
(`createDomOrchestrator` = `createDOMEngineOrchestrator`, ORCHESTRATOR_VERSION 1.0.0):

- **Module registry** (`registry.js`): 9 modules — inspection, snapshot, layout,
  accessibility, functional, dynamic, runtime, scenario-generation, bug-detection.
  All have id/name/description/priority (10–90)/dependencies/input+output schema
  descriptors/errorConfig (interaction modules retryMax 0). `validateRegistry()`
  passes; no duplicates; no circular dependencies. Dependencies: functional,
  dynamic, scenario-generation, bug-detection → inspection (mandatory).
- **Planning** (`planner.js`): parallel passive wave (snapshot, layout,
  accessibility, runtime) vs serial interaction modules; `validatePlan` ok.
- **Retry policy** (`recovery.js`): passive modules retry ≤2 with backoff 250ms
  exponential; interaction modules never retry (idempotency guard). Wired into
  `runModule` via `withRecovery`.
- **Execution context** (`context.js`), shared-data manager (`data.js`,
  `acquire(kind, producer, {ttlMs=30000})`, invalidation on navigation),
  event bus (`events.js`), aggregation (`aggregate.js`), performance manager.

## 3. Integration state (what B2+ will exercise)

| Capability | State |
|---|---|
| User module selection → orchestrator | AVAILABLE (A2: `domModuleSelection` persisted on qa_runs + matrix_runs, migration 057; bridge maps to coverage) |
| Browser/CDP reuse | AVAILABLE — `attachBrowser()` records the ENGINE's browser; no second browser |
| Phase 03 inspection | AVAILABLE (`server/dom/engine.js`, `redactAndValidate` sensitive-value scrubbing verified) |
| Phase 04 snapshot | AVAILABLE (`server/dom/snapshot.js`, fingerprint/compare) |
| Phase 05/06/07/08/09 engines | AVAILABLE (layout/, accessibility/, functional/, dynamic/, runtime/) |
| Phase 10 scenario-generation | AVAILABLE (qaInference + review workflow; draft→approved→execute) |
| Phase 11 bug detection | AVAILABLE (merge ≥3 distinct sources; VERIFIED_SOURCES) |
| Orchestration EXECUTION of modules | **PARTIAL — runModule has ZERO production callers (G3).** The bridge drives the engines' own phase loops; orchestrator records/coordinates but does not dispatch. |
| Retry without rerunning completed | **NOT AVAILABLE at orchestrator level (G4)** — recovery.js retries only within a single module dispatch. |
| Progress → UI SSE | **PARTIAL (G5)** — `eventSubscribe` exists but is not wired into `/api/sessions/:id/events` (uses `services.events`). No overall percentage. |
| Firefox/BiDi | CDP features Chromium-only by design; BiDi Unsupported (Playwright 1.62.0). Chromium = verified engine. |

## 4. Test infrastructure available for E2E

- `server/qa/fixtureSite.js` `startQaLab()` — ephemeral port, 34 seeded defects,
  login qa@lab.test/lab-pass, /api/fail 500, multi-page app.
- `server/runtime/fixtures.js` — FIXED port 3317 (`QASE_RUNTIME_FIXTURE_PORT`)
  → browser suites must run sequentially.
- `server/dom/fixtures.js` (15 scenarios incl. iframes/shadow/SPA/large-DOM),
  `snapshotFixtures.js` (21), `functional/fixtures.js` (14), `dynamic/fixtures.js` (22).
- `server/phase14s4.e2e.test.js` — 16-step real-app harness pattern (auth + CSRF,
  memoryAuth owner/developer/viewer, `createConfiguredApplicationServices`).
- Browser gating: `QASE_RUN_BROWSER_TESTS=1`, private hosts allowlist
  `QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1`.
- Known pre-existing: `qa/engine.integration.test.js` whole-file run hangs;
  `qa/*.test.js` directory glob shows suite-level pending-promise noise —
  every file passes individually.

## 5. Incomplete implementations / gaps (NOT to be reported as working)

1. **G3** — orchestrator `runModule` never called by engines → "parallel
   execution" (DOM-E2E-026) and orchestrator-level retry (DOM-E2E-027) are
   unexecuted paths as of this audit.
2. **G4** — no retry-without-rerunning-completed-module support.
3. **G5** — progress events not surfaced on the SSE stream.
4. Scenario DOM-E2E-023 (evidence-storage failure) only has in-memory
   assertions; no persisted-failure simulation exists.
5. DOM-module-level viewport E2E (DOM-E2E-007) not present — only the Phase 14
   compat matrix covers viewports.

These gaps are implementation gaps, not execution failures. Phases B2–B5 will
either exercise the paths (where implemented) or record them honestly.

## 6. Features available / partial / unavailable

- **Available**: 9-module registry, plan/context/events/data/aggregation,
  per-module bridges with flags (default OFF; master `QASE_DOM_ENGINE`),
  inspection/snapshot/layout/a11y/functional/dynamic/runtime engines, scenario
  generation + review + execution, bug detection, evidence artifacts, reporting
  surfaces, migrations 046–057, security (URL policy, SSRF, RBAC on DOM routes,
  audit log, masking), perf admission caps, compat matrix tests.
- **Partially implemented**: orchestrator-driven execution (records, does not
  dispatch), progress SSE, evidence-failure simulation.
- **Unavailable**: WebDriver BiDi, Firefox CDP features, staging environment.
