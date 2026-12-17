# Microsoft Edge DOM Phase Execution Controller — architecture & reuse map

**Ticket #24336 (Phase E1). Companion doc: `docs/dom-phase-execution-controller.md` (Safari track, tickets #23200–#23206).**

This document is the Prompt 01 §2 pre-implementation audit, verified against the
working tree at 2026-12-11 (branch `prod-rollback-2026-10-27` = NIHARIKA lineage,
origin up to date). No code was changed to produce it.

---

## 0. Honest ground statement

**No Edge "Prompt 00" deliverable exists.** A full-tree search for Edge DOM
roadmap/initialization artifacts (`edge-dom`, `EdgeDOM`, `edge-00`, Edge DOM
intelligence specs) returns nothing in `.drytis/specs/` or `docs/`. The
Safari-era Prompt 00 (`safari-00-roadmap.md`) has no Edge counterpart.

The **14-phase table in Prompt 01 §3 is therefore the only Edge phase source**.
The Edge catalog (E2, ticket #24337) is seeded verbatim from that table, and
every phase starts `Not Started` — there is no verified Edge history to
establish any other status.

## 1. Component reuse map (Prompt 01 §2, all 14 audit points)

| # | Audit point | Verified reusable component | Location |
|---|---|---|---|
| 1 | Edge architecture / browser adapter | Real Edge binary provisioned & probed: Edge 124.0.2478.67 at `/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge` (persistent volume, setup-script extraction), probed by `localBrowserEntry` 'edge' | `server/localBrowserRegistry.js:76-84` |
| 2 | Chrome/Safari phase mechanisms | The DOM Phase Execution Controller itself — built for the Safari roadmap; generic, catalog-parameterized layers + Safari data | `server/domPhaseExecution/*` |
| 3 | Phase registry | Data-driven `definePhaseCatalog(phases, {version})` — validates unique numbers, dep references, DAG, seed-status vocabulary; frozen output | `server/domPhaseExecution/phaseCatalog.js` |
| 4 | Task/job execution services | Controlled 12-step execution workflow, locks, immutable append-only history | `server/domPhaseExecution/executionController.js` |
| 5 | Dependency management | `validatePhaseDependencies` + `registryHasCycles` (DAG check) | `server/domPhaseExecution/dependencyValidator.js` |
| 6 | Background workers / queue | Not needed: the controller runs synchronously in-process under the registered production service `qase-b5a7a79` (`exec node server/index.js`, port 5174) | `get_project_details` background services |
| 7 | Execution locks / concurrency | Process-local `createExecutionLocks()` (map keyed by phase number) + postgres `pg_try_advisory_lock` + `dom_phase_locks` lease (`lease_owner/lease_token/lease_expires_at`, heartbeat) | `executionController.js:62-79`; `server/postgres/executionQueue.js`; migration 062 |
| 8 | DB models / migrations | `dom_phase_state`, `dom_phase_executions`, `dom_phase_locks`; additive-only migration convention; latest migration **063** → Edge track migration is **064** (renumber at build time if the branch advances, per the 062-rename precedent) | `server/postgres/migrations/062_*.sql`, `063_safari_defect_detection.sql` |
| 9 | Test execution & reporting | Phase suites run via `node --test`, honest pass/fail/skip counts, evidence via `artifactStore` seam | `executionController.js` step 6/9 |
| 10 | Logging / monitoring / audit | `operationalLogger` SAFE_FIELDS allowlist + `auditLog.record` on every auth decision | `server/operationalLogger.js`; `api.js:72-74` |
| 11 | Retry / recovery | retry (new record, `retryCount`), resume from last completed step (step ledger), interrupted-execution closing | `executionController.js` (retry/resume/cancel) |
| 12 | UI for phase tracking | `#/dom-phases` view: 15 Safari phases, per-row Execute/Validate/Resume/Retry/Cancel + details drawer | `public/domPhasesView.js:85`; `public/app.js:528-538`; `index.html:601-806` |
| 13 | API endpoints / auth | `/api/dom-phases*` route family under /api auth+CSRF gate; EXECUTION_ROLES `['owner','admin','developer']`, READ_ROLES + viewer; 409 with actionable reason, 404 terse, no-store | `server/domPhaseExecution/api.js:38-39`; `server/app.js:1300-1308` |
| 14 | Env config / feature flags | Dual store mode (`QASE_RUN_STORE` local JSON vs postgres branch), one `.env` (88 keys, backend-managed), env-read convention | `server/serviceFactory.js:478-506` (local), `631-653` (postgres) |

## 2. Architecture decision — Edge is a TRACK, not a parallel system

The existing controller is Safari-specific in exactly three places
(`phaseCatalog.js` data, `dependencyValidator.js` probe, `phaseState.js`
Safari-ladder reconciliation); everything else is catalog-parameterized.
Extending rather than duplicating (Prompt 01 §2 rules):

| Concern | Safari (unchanged) | Edge (new) |
|---|---|---|
| Catalog | `PHASE_CATALOG` (15 Safari phases, v3.0.0) | `EDGE_PHASE_CATALOG` via the same `definePhaseCatalog()` (14 Edge phases, `edge-dom-01..14`) |
| Local state file | `.qase/domPhaseState.json` | `.qase/edgeDomPhaseState.json` |
| Local execution log | `.qase/domPhaseExecutions.json` | `.qase/edgeDomPhaseExecutions.json` |
| Postgres rows | backfilled `track='safari'` (migration 064) | `track='edge'` |
| Locks | process map + advisory locks, track-scoped | same, track-scoped |
| API | `/api/dom-phases*` (byte-identical routes) | `/api/dom-phases/edge*` sub-routes |
| UI | Safari tab (visually unchanged) | Edge tab in the same `domPhasesView` |
| Environment probe | `safariEnvironmentProbe` (QASE_SAFARI_WEBDRIVER_URL) | `edgeEnvironmentProbe` (real msedge binary/channel) |

**Safari-preservation guarantee:** the Safari catalog data, state-file
behavior, probe, routes and tests are not modified; the only shared-file
changes are additive injection seams (constructor options), and every existing
Safari test expectation must keep passing unchanged (regression gate in every
phase E2–E6).

### Status-field mapping (Prompt 01 §4 → QASE data structures)

Prompt 01 asks for separate implementation / execution / validation /
integration statuses. QASE's contract:

- **implementationStatus / integrationStatus / testingStatus** — the three
  sub-status tracks on each phase-state row (E2 seeds all `Not Started`);
- **execution status** — lives on each immutable execution record (its own
  lifecycle, `previousExecutionId` links retries);
- **primaryStatus** — derived (`phaseState.primaryFromSubStatuses`), can only
  tighten to Failed/Blocked, never loosen.

This satisfies "Do not use one status field to incorrectly represent all
four": validation = `testingStatus`; execution = per-record status; the
derivation rule prevents a blocked/unexecuted test ever becoming a pass.

### Dependency ladder (Prompt 01 §3, seeds for E2)

`01→02→03→{04,07,08,09,10,12}; 4→5→6; 11←{03..10}; 13←{02..12}; 14←13`
(edges 12/13 carry narrower dep sets per the phase table's own dependencies:
12 depends on 03; 13 depends on 02–12; all satisfied-dep convention consistent
with `definePhaseCatalog` validation).

## 3. Conflict register

1. **Postgres PK collision (resolved design):** 062's `dom_phase_state` /
   `dom_phase_locks` PK is `phase_number` alone — the repo header documents it
   as project-global with no track column. Two tracks sharing phase numbers
   would collide. Resolution (E4, #24339): migration 064 adds `track TEXT NOT
   NULL DEFAULT 'safari'` + composite PKs `(track, phase_number)`; executions
   stay `execution_id` PK (UUID globally unique) + `(track, phase_number)`
   index. Additive only; zero data loss; verified by EPC-019-style migration
   tests.
2. **Safari seed/reconciliation isolation (resolved design):** `reconcilePhaseNumbers`
   (the 05→06–14 Safari ladder shift) must never run against Edge rows — E2
   gates it to the Safari track.
3. **Environment gate hard-coding (resolved design):** `dependencyValidator.js:128`
   hard-codes `phaseNumber >= 2` with `safariEnvironmentProbe`. E2 replaces the
   hard-wiring with a catalog-declared `browserGated` flag + per-track probe
   injection (Safari wiring passes `safariEnvironmentProbe`, unchanged).
4. **Migration numbering (monitored):** 064 is free on this branch; if the
   branch advances before E4 lands, renumber following the 062 renumber
   precedent (memory: `dom-phase-controller-plan.md`).
5. **Two-orchestrator ambiguity (no conflict):** this controller drives the
   phase-execution layer only (`server/domPhaseExecution/`), NOT
   `qa/dom/orchestrator.js` and NOT `domIntelligence/orchestration/manager.js`
   (the 9-module QA-run orchestrator) — same scope discipline as the Safari
   track.
6. **Edge binary path policy:** the E2 probe uses the
   `localBrowserRegistry` edge entry paths first (volume-backed, survives
   container replacement) and Playwright `msedge` channel as the fallback
   detection — actual validation never substitutes Chromium (Prompt 01 §11).

## 4. Construction map (serviceFactory extension points)

- Local branch: `serviceFactory.js:478-506` — mirror the Safari construction
  with the Edge catalog/state/log/controller/report (E4 wires
  `services.edgeDomPhaseController` etc.).
- Postgres branch: `serviceFactory.js:626-653` — `createPostgresPhaseExecutionRepository(pool, { catalog: EDGE_PHASE_CATALOG, track: 'edge' })`.
- Routes: `app.js:1300-1308` — register the Edge route family alongside the
  Safari one.
- UI: `public/domPhasesView.js` + `#/dom-phases` (E5 track switcher).

The Safari service handles (`services.domPhaseController`, `domPhaseState`,
`domPhaseExecutions`, `domPhaseFinalReport`, `domPhaseCatalog`) keep their
names and construction for existing consumers; Edge handles are new names.

## 5. Phase plan

E1 #24336 (this doc) → E2 #24337 catalog/state/probe → E3 #24338
execution/concurrency/retry → E4 #24339 migration+API → E5 #24340 UI →
E6 #24341 PEC-001…020 + regression + final report. **STOP after E6: no Edge
implementation phase 01–14 is ever executed by this controller work** — they
are registered, displayed and governed only.

---

## 6. Validated end-state (E6 complete, 2026-12-11)

All six phases are built and verified. The controller work STOPS here per
Prompt 01: **all 14 Edge phases remain `Not Started`; zero execution
records exist** (verified live: 0/14 beyond Not Started, 0 records in
`.qase/edgeDomPhaseExecutions.json`).

### Registry (live, `/api/dom-phases/edge`)

14 phases `edge-dom-01`…`edge-dom-14`, dependency ladder
`1[]  2[1]  3[2]  4[3]  5[4]  6[5]  7[3]  8[3]  9[3]  10[3]
11[3,4,5,6,7,8,9,10]  12[3]  13[2,…,12]  14[13]`, 12 browser-gated
(all except 01 audit and 11 AI generation), all sub-statuses
`Not Started`, retryCount 0. Phase 01 `dependencyStatus: Satisfied`;
every other phase honestly `Incomplete` on its unmet prerequisites.

### Evidence pointers

- **Live EPC-001…020 acceptance run:**
  `server/domPhaseExecution/epcEdgeSuite.mjs` →
  `.drytis/reports/epc-validation-report.{json,md}`
  (12 passed · 0 failed · 0 blocked · 9 not executed — the 9 are the
  execution-observing scenarios that require executing an Edge phase,
  honestly reported per the STOP rule; their semantics are unit-verified in
  `edgeExecutionController.test.js`). EPC-009: 12/12 gated phases
  `environment.available=true` — the REAL Edge binary (124.0.2478.67) is
  probed and launch-verified, never Chromium.
- **Chrome + Safari regression (EPC-018):** 2351/2516 tests pass, 0 fail
  across `server/dom`, `server/layout`, `server/dynamic`, `server/runtime`,
  `server/domPhaseExecution` (incl. Safari track), `server/safari`,
  `public`. The delta vs. "tests" is browser-gated WebKit skips, not failures.
- **Unit/integration:** domPhaseExecution 112/112 (25 Edge catalog/probe,
  15 Edge controller incl. EPC-002…020 semantics, 18 API incl. the Edge
  mount, Safari regressions), serviceFactory 6/6, app 35/35, migrations 5/5,
  server/edge 69 (67 pass, 2 browser-gated), browserAdapters/orchMatrix 34/34,
  frontend 647/647.

### Known board anomaly

Tickets #24336–#24341 are invisible in the board listing (Done-column cap)
and `update_ticket` 404s on them; ticket notes live in
`.drytis/memory/edge-dom-controller-plan.md`.

### Next step (requires explicit authorization)

Phase 01 (`Edge Architecture and Compatibility Audit`) is the only phase
with `dependencyStatus: Satisfied` — it is ready to execute on explicit
request via `POST /api/dom-phases/edge/1/execute` (owner/admin/developer).
Nothing runs until that request is made.
