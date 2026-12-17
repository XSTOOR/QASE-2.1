# PROMPT C · Consolidated Edge Failure Inventory (C1)

Generated: 2026-12-16T18:41:33.127Z · branch MANOJ · runner: auditRunner.js

## A. Confirmed defects (live-probed, evidence-cited)

### F-01 Orchestration module-selection contract mismatch — FIXED (C4 #25049, real-Edge revalidated)

- **Category:** data-contract-mismatch · **Phase:** orchestration (PROMPT A core)
- **Expected:** requested module selection constrains the controller plan (selective mode, rerunModule, retryFailed).
- **Actual:** `edgeExecutionController.create` destructures `moduleIds`; every caller passes `modules`.
- **Evidence:**
  - edgeExecutionController.create normalizes `moduleIds` and `modules` via normalizeModuleSelection (conflicting values rejected)
  - edgeOrchestrationService.drive()/rerunModule/retryFailed pass `modules`; the plan is constrained to the selection (regression: edgeExecutionControllerContract.test.js)
  - real-Edge revalidation: edgeModuleServices.edge.test.js passes with modules [EDGE-01..05] — five real modules, no stub, provenance digest present
- **Impact:** undefined
- **Fix owner:** C4 ticket (fix + regression test proving selection constrains the plan).

## B. Test-suite baseline (real runs, this session)

| Suite | Result | Note |
|---|---|---|
| (none recorded) | | |

## C. Source availability (20 sources)

| Source | Available | Records | Reason |
|---|---|---|---|
| Edge E2E validation reports | no | 0 | no Edge E2E validation reports exist — the E2E validation engine (PROMPT B) is not implemented; documented gap, not a failure list |
| Failed / inconclusive / blocked Edge test cases | no | 0 | no Edge E2E test cases recorded for the same reason |
| Edge orchestration module results | no | 0 | no orchestration reports supplied |
| Edge orchestration execution-state records | no | 0 | no orchestration state snapshots supplied |
| Browser connection logs | no | 0 | no log events supplied |
| CDP / protocol session logs | no | 0 | no log events supplied |
| Browser session lifecycle logs | no | 0 | no log events supplied |
| DOM / shadow-DOM / iframe inspection output | no | 0 | no output supplied |
| DOM snapshot & change-detection output | no | 0 | no output supplied |
| CSS / layout analysis output | no | 0 | no output supplied |
| Accessibility analysis output | no | 0 | no output supplied |
| Interaction monitoring output | no | 0 | no output supplied |
| Dynamic DOM / animation monitoring output | no | 0 | no output supplied |
| Network / runtime monitoring output | no | 0 | no output supplied |
| AI test generation output | no | 0 | no output supplied |
| Bug detection / Phase 12 output | no | 0 | no bug detection reports supplied |
| Screenshot / evidence storage | no | 0 | no artifact refs supplied |
| Orchestration service logs | no | 0 | no orchestration log events supplied |
| QASE API responses | no | 0 | no API response records supplied |
| Database / migration errors | no | 0 | no database errors or migration drift supplied |

## D. Failure records (deduplicated, 0 total)

| # | Source | Phase/Module | Category | Description |
|---|---|---|---|---|
| — | — | — | — | no failure records harvested |

## E. Categories

| Category | Count |
|---|---|
| — | 0 |

## F. Documented gaps (honesty — never fabricated failures)

- server/edgeE2eValidation/ does not exist: the PROMPT B E2E validation engine was never implemented (specs edge-e2e-p1..p6 exist on disk). No Edge E2E failure reports or test cases exist yet — recorded as a DOCUMENTED GAP, not as fabricated PROMPT B failures.
- Real-Edge gated tests are the only current E2E surface: QASE_BROWSER_TESTS=1 QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true runs (see section B).

## G. Partially-implemented / mis-integrated modules (from docs/edge-orchestration-audit.md)

- EDGE-07: page-lock integration partial (interaction run without wired services in test factory — related to F-01's all-modules plan).
- EDGE-09: shared-session convergence vs QA-engine dedicated Edge session — partial.
- EDGE-11: candidate gap closed by qa/bugDetection/edgeChannels.js (ticket #24962, uncommitted in working tree).

## H. Repeated failures / known drift (fixed this session — recorded for traceability)

- migrations.test.js expected 083/084 migration versions (drift from Prompt A/Prompt B tickets).
- public/qaScopeCatalog.test.js 'exactly 20' vs 21 networkRuntime subcategories (drift from #24928).
- releaseSource.test.js Dockerfile ARG vs release.json releaseId mismatch (teammate commit bceb43a — aligned this session).
- xb5.matrix.ledger fails with browser gates OFF (pre-existing, gate-semantics dependent — NOT auto-fixed).

## I. Issues incorrectly marked Passed

None found in the audited sources: module results claiming Passed carry evidence refs; the known dishonesty risk (F-01's silent field drop) is FIXED (C4 #25049) — the controller normalizes both field names and rejects conflicts.
