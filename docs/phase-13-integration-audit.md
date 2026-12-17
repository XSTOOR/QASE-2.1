# PHASE 13 — P13-1 Integration Audit and Documented Mapping Tables

Ticket #24989 (Phase 13 · P13-1). Documentation only — no code, no schema changes.
Everything below is grounded in the code at commit `ee37325` (MANOJ) with file:line
citations; nothing is assumed. This document is the binding reference the
remaining Phase 13 tickets (P13-2 … P13-9, #24990–#24997) implement against.

---

## 1. Ground-rule decisions (binding for all Phase 13 tickets)

| # | Decision | Rationale (grounded) |
|---|----------|----------------------|
| D1 | **One orchestration engine, no parallel path.** The QA-run Edge path drives the Prompt A engine (`server/edgeOrchestration/`) through its existing service/route surface. Phase 13 adds *wiring*, never a second controller, queue, or report. | The engine (O1–O9, #24970–#24978) already owns DAG execution, session/lock, statuses, state, REST/SSE, and the 22-section report; duplicating any of it violates Prompt A §1.3. |
| D2 | **`generated ≠ executed` stays load-bearing.** EDGE-10 output is staged-for-review with `counts.generated` vs `counts.executed` (executed frozen 0 until a separate explicit run); the QASE UI must keep that distinction visible. | `EDGE_MODULE_ROWS` EDGE-10 description (registry.js:269) and §13 of the master spec. |
| D3 | **No auto bug creation.** The Option A boundary is preserved end-to-end: finding review (POST /api/sessions/:id/findings/:findingId/review) → createBug hook; EDGE-11 only *prepares* reports. | registry.js:291; `server/qa/bugDetection/` Option A flow; Prompt A master §12. |
| D4 | **Chrome/Safari untouched.** All Phase 13 wiring is Edge-scoped: engine === 'edge' paths, `edge-dom-*` phases, `edgeOrchestration` services. Cross-browser comparison continues to surface through the existing `crossBrowserComparison` and matrix coverage. | Master spec ground rules; UCB/Safari suites must stay green. |
| D5 | **Teammate in-flight files are never edited.** Phase 13 wiring goes through additive blocks, dynamic imports, and new files; `server/qa/engine.js`, `public/app.js` hunks, `public/networkRuntime*`, `qaEvidenceView.js`, etc. are off-limits unless the hunk is separable and additive. | The repo carries a large concurrent workstream (Prompt B / Edge Investigation, commit `ee37325`); merge conflicts on shared files are the main delivery risk. |
| D6 | **Honest statuses everywhere.** No invented percentages, no fabricated evidence, empty sections reported as empty. | Same policy as O1–O9 (validated in docs/edge-orchestration-validation-report.md). |
| D7 | **The mapping tables in this document are the single source of truth** for status/severity/category translation across the Phase 13 tickets. Any deviation must update this doc in the same change. | P13-1 is the contract artifact; later tickets cite it. |

---

## 2. Vocabulary inventory (what exists today, verbatim)

Four disjoint status vocabularies are in play. Phase 13 must translate, never merge them.

### 2.1 Module-result vocabulary — 14 values (Edge orchestration)
`server/edgeOrchestration/edgeModuleRegistry.js:26-30` `MODULE_RESULT_STATUSES`:
`Passed, Failed, Blocked, Skipped, Inconclusive, Not Supported, Timed Out, Cancelled, Invalid, Errored, Recoverable Failure, Interrupted, Partially Completed, Never Ran`

### 2.2 Test-case execution ladder — 5 values (+ 3 run-lifecycle add-ons)
`server/qa/testCaseExecution.js:22-50` (`executionStatusOf` / `runVerdictToStatus`):
`Skipped, Passed, Failed, Inconclusive, Blocked` — where unknown/`partial`/`error` fold to `Inconclusive`.
The underlying unified 8-status enum `server/qa/executionStatus.js:27-36` also defines
`Not Started, In Progress, Requires Revalidation` (case-row bookkeeping, not results).

### 2.3 Run statuses and outcomes
- `server/runLifecycle.js:31` `SESSION_STATUSES`: `idle, queued, running, awaiting_input, done, error, interrupted, paused, cancelled` (terminal: done/error/cancelled).
- `server/runLifecycle.js:78` `RUN_OUTCOMES`: `completed, partial, blocked, failed, timed_out, cancelled, review_failed` — with the documented COMPLETED→done+completed / FAILED→error+failed / BLOCKED→error+blocked / PARTIAL→done+partial / TIMED_OUT→error+timed_out / CANCELLED→interrupted+cancelled mapping (runLifecycle.js:19-27).

### 2.4 Phase primaryStatus (domPhasesView / edgePhaseCatalog, phases 1–14)
`server/domPhaseExecution/phaseCatalog.js:52-54`:
`Not Started, In Progress, Completed, Failed, Blocked, Requires Revalidation`
Sub-statuses (Impl/Intg/Test chips): same + `Verified, N/A` (phaseCatalog.js:47-49). Today 11/13/14 seed Completed (edgePhaseCatalog.js; O9, #24978).

### 2.5 Bug severity ladders (two, deliberately different)
- Findings: `server/qa/findings.js:14` `SEVERITIES = ['critical','high','medium','low','info']` (DB CHECK, migration 002:151).
- Bugs: `server/bugService.js:24` / `server/qa/findingReview.js:18` `['low','medium','high','critical']` (DB CHECK, migration 028:18). Bridge for `info`: `server/domIntelligence/bugDetection.js:318-321` maps `info → low`. Edge a11y phase 7 uses the word `informational` (`server/edge/phase7Api.js:41`).

### 2.6 Finding categories — three counts that must be reconciled
- `server/qa/findings.js:51` **`CATEGORIES` — 16 values** (the master spec's "15" + later-added `database`): functional, navigation, forms, layout, visual, animation, responsive, accessibility, performance, console, network, content, security, seo, dom, database. The QA-run finding funnel (`candidate()`, findings.js:66) normalizes unknown → functional.
- `server/qa/domTestGen/schema.js:46-57` **test-case generation categories — 14 values** (3 Edge-only: network-runtime, edge-compat, high-risk-workflow), mirrored at `public/edgeTestGenDashboard.js:38-42`.
- `server/qa/reportingSchema.js:39-43` **reporting superset — 20 values** (adds network-runtime, ui-consistency, compliance, founder).
The master spec's "15 DOM categories → module ids" table (below, §5) is built on the findings `CATEGORIES` list minus `database` (DB-detector produced, not a DOM surface) — i.e. the original 15 — with `database` mapped to the runtime channel for completeness.

---

## 3. Table A — Module result status → test-case execution ladder (§6.1 contract)

Binding mapping for P13-5. Left column = `MODULE_RESULT_STATUSES`; right = the
5-value case ladder + the documented extra value (Cancelled) that P13-5's
execution-history persistence must carry explicitly.

| Module result status | Case ladder | Notes |
|---|---|---|
| Passed | Passed | direct |
| Failed | Failed | direct |
| Blocked | Blocked | direct |
| Skipped | Skipped | direct |
| Inconclusive | Inconclusive | direct |
| Timed Out | Failed | via `executionStatus.js` LOAD_STATE_MAP: 'TIMED OUT' → FAILED; result detail preserves the module-side wording |
| Cancelled | Cancelled | **not in the 5-value ladder** — persisted as its own value in the per-case execution history (P13-5 migration) and reported; folded to Inconclusive only in legacy single-value consumers that lack the field, with the reason retained |
| Not Supported | Blocked | capability-gated honest skip; reason recorded |
| Invalid | Inconclusive | contract violation (O2 validation failure) — not a product defect |
| Errored | Failed | infrastructure/module error, distinct from product Failed; detail carries the class |
| Recoverable Failure | Failed | retried outcome that stayed failed after the retry budget (O4) |
| Interrupted | Cancelled | process/session interruption (O4 recovery vocabulary) |
| Partially Completed | Inconclusive | some sub-steps passed; aggregate honesty rule (O5 progress = completed/total only) |
| Never Ran | Skipped | pre-blocked by dependency failure; reason = blocking module |

Inverse direction (case ladder → run verdict, P13-5): existing `runVerdictToStatus`
(testCaseExecution.js:43-50) is unchanged and authoritative.

---

## 4. Table B — Severity mapping (findings/Edge → bugs)

Binding for P13-6. Findings ladder has `info`; bug ladder does not. The shipped bridge:

| Finding severity (findings.js) | Bug severity (bugService) | Rule |
|---|---|---|
| critical | critical | direct |
| high | high | direct |
| medium | medium | direct |
| low | low | direct |
| info | low | `bugDetection.js:318-321` `mapSeverity` — the documented floor; the informational marker is preserved on the finding (defectCategory + review note), NOT on the bug title |

Edge phase-7's `informational` (phase7Api.js:41) normalizes to `info` before entering the funnel (a11y engine keeps severity ranking; category stays `accessibility`). Severity caps from the Edge diagnostics channel (edgeChannels.js:160-170, e.g. `duplicate-id`/`missing-accessible-name` cap `medium`) apply *before* review and are already enforced — no Phase 13 change.

---

## 5. Table C — DOM finding categories → producing module(s)

Binding for P13-3/P13-4/P13-8. Left = the findings `CATEGORIES` list (§2.6); right =
the module that produces/validates findings of that category in an Edge orchestration
(EDGE-01..EDGE-11, registry.js:63-311). Secondary = other modules whose outputs can
contribute. This is the first such table in the codebase (no categoryToModule map
exists today); the honest sources are `sourceClassOf` (bugDetection.js:146-156),
`EVIDENCE_REFS` (bugDetection.js:34-44), the Edge diagnostics channel map
(edgeChannels.js:160-170), and the registry `capabilities` lists.

| Category | Primary module | Secondary | Grounded in |
|---|---|---|---|
| functional | EDGE-07 Interaction Testing | EDGE-02 | sourceClassOf 'functional'; interaction covers buttons/links/forms |
| navigation | EDGE-07 | EDGE-02 | page.js broken_anchor→navigation; interaction link tests |
| forms | EDGE-07 | EDGE-02 | interaction forms testing |
| layout | EDGE-05 CSS and Layout Analysis | EDGE-02 | capabilities 'layout-defect-detection'; sourceClassOf 'layout' |
| visual | EDGE-05 | EDGE-08 | page.js distorted_image→visual; layout metrics |
| animation | EDGE-08 Dynamic DOM and Animation Monitoring | — | capabilities 'mutation-monitoring','animation-diagnostics' |
| responsive | EDGE-05 | EDGE-03 | page.js horizontal_overflow→responsive |
| accessibility | EDGE-06 Accessibility Analysis | EDGE-03 | capabilities 'a11y-findings'; phase7 categories |
| performance | EDGE-09 Network and Runtime Validation | EDGE-08 | network/runtime performance signals |
| console | EDGE-09 | — | RUNTIME_ISSUE_CATEGORIES→console (edgeChannels.js:48-53) |
| network | EDGE-09 | — | NETWORK_CATEGORY (edgeChannels.js:44-47) |
| content | EDGE-02 DOM Inspection | EDGE-04 | page.js broken_image/missing content |
| security | EDGE-09 | — | runtime security signals (no dedicated Edge module — honest gap, see §7) |
| seo | EDGE-02 | — | page.js missing_title→seo |
| dom | EDGE-02 DOM Inspection | EDGE-03, EDGE-04 | duplicate-id→dom (edgeChannels.js:162); snapshot drift |
| database | (n/a — not a browser DOM surface) | EDGE-09 runtime channel | added to CATEGORIES in 6c7d349 for DB-detector findings; never a DOM category |

Rules that ride with Table C:
- R1: a category with primary module `X` is only marked "covered in this run" if module X reached a terminal status (Table A applies for reporting).
- R2: generation categories (schema.js 14 values) are NOT this table — test-case categories describe the *case*, not the finding; P13-4 records them on the test-case row as `domModule` (below).
- R3: `database` findings never claim an Edge module; the dashboard shows them as non-DOM (P13-8).

---

## 6. Table D — EDGE module → phase, gate, evidence (traceability spine)

For P13-4 (traceability) and P13-8 (dashboard). Verbatim from EDGE_MODULE_ROWS
(registry.js:63-311; gates GATE_ENV_NAMES lines 49-54; deps §5.1 lines 57-62):

| Module | Phase | Gate env | Required deps | Optional deps | Key outputs |
|---|---|---|---|---|---|
| EDGE-01 Browser Connection | edge-dom-02 | QASE_EDGE_ENABLED | — | — | session health, capabilities, channel evidence |
| EDGE-02 DOM Inspection | edge-dom-03 | QASE_EDGE_ENABLED | 01 | — | element inventories, counts.inspected, inspection evidence |
| EDGE-03 Shadow DOM and Frame Inspection | edge-dom-04 | QASE_EDGE_ENABLED | 01, 02 | — | per-root inventories |
| EDGE-04 Snapshot and Change Detection | edge-dom-05 | QASE_EDGE_ENABLED | 01, 02 | — | snapshots, drift deltas |
| EDGE-05 CSS and Layout Analysis | edge-dom-06 | QASE_EDGE_ENABLED | 01, 02 | — | layout metrics, layout defects |
| EDGE-06 Accessibility Analysis | edge-dom-07 | QASE_EDGE_ENABLED | 01, 02 | — | WCAG findings + severity |
| EDGE-07 Interaction Testing | edge-dom-08 | QASE_EDGE_INTERACTION_ENABLED | 01, 02 | — | interaction results per approved case (never auto-retried) |
| EDGE-08 Dynamic DOM and Animation Monitoring | edge-dom-09 | QASE_EDGE_ENABLED | 01, 02 | — | mutation/animation diagnostics |
| EDGE-09 Network and Runtime Validation | edge-dom-10 | QASE_NETWORK_RUNTIME_VALIDATION | 01 | — | network/console/JS failures classified |
| EDGE-10 AI Test Generation | edge-dom-11 | QASE_EDGE_ENABLED | 02 | 03–09 | staged cases (generated ≠ executed) |
| EDGE-11 Bug Detection and Evidence | edge-dom-12 | QASE_BUG_DETECTION | 02, 10 | — | validated findings, correlation, bug drafts (never auto-created) |

---

## 7. Integration audit — gaps P13-2 … P13-9 close (each with its ticket)

Grounded in the master-spec researcher audit (HEAD ee37325) plus this session's O1–O9 work:

1. **Run creation has no channel concept.** POST /api/sessions (app.js:3123) validates engine (incl. 'edge') but carries no browserChannel; runRuntime resolveRunRuntime is STABLE-ONLY for Edge. → **CLOSED by P13-2 (#24990)**: `server/qa/browserChannelSelection.js` (shared normalizer, names + Playwright ids), channel-aware `resolveRunRuntime({browserChannel})` with honest `CHANNEL_UNAVAILABLE` (never stable/Chromium fallback), `session.browserChannel` in both stores + `087_qa_runs_browser_channel.sql` (additive text column) + repository insert/hydrate/list, route validation (400 on junk / non-Edge pins), frontend `edgeChannelSelect.js` + New QA Run Edge channel select (installed-only options from GET /api/edge/capabilities; hidden for non-Edge engines; stable selection stays unpinned — it IS the env default).
2. **QA-run path does not drive the orchestration engine.** Edge runs use the phase-level services; the Prompt A engine is only reachable via its own REST surface. → P13-3 (#24991): Edge run path drives the engine (15-step behavior), DOM module selection with dependency auto-include (reuse the O7 view logic), selective rerun surfaces.
3. **Test cases lack channel/version/domModule/generationSource.** test_cases carries source/source_run_id/source_url/last_execution + domTarget + ai mappings (025/029/071/061/083), but no channel/version/domModule/generationSource queryable fields. → P13-4 (#24992): additive columns (migration), traceability navigation (case → element/evidence via Table D), duplicate-prevention verification.
4. **No per-case execution history.** Single last_execution snapshot; reruns exist at networkRuntime/edgeDyn/unified-executions/phase levels only. → P13-5 (#24993): per-case execution history (migration), §6.2 result details, Table A applied, rerun/failed-only/run linkage original↔rerun.
5. **Bug CRUD has no role gates; 'informational' boundary needs surfacing.** bugApi CRUD is ungated; severity mapping (Table B) exists but is not surfaced in the UI. → P13-6 (#24994): developer+ mutation gates, Table B surfaced, lifecycle verification (existing UI reused), duplicate prevention (fingerprint, 028/060).
6. **Artifact bytes are session-gated only.** /api/sessions/:id/artifacts/:artifactId requires the session but no ownership/role check. → P13-7 (#24995): access-control fix, orchestration evidence links (session-scoped ART- ids), evidence availability validation, sensitive masking verification.
7. **DOM dashboard not mounted; phase statuses derive from catalog seeds only.** edgeTestGenDashboard mounts only inside testCaseView after generation. → P13-8 (#24996): real mount, Phase 13 metric set, combinable filters, richer phase statuses from execution records (PHASE_STATUS_VOCABULARY + execution records, not seeds), browser-specific cards.
8. **No end-to-end validation of the integrated surface.** → P13-9 (#24997): 17.1–17.7 E2E matrix, 25 acceptance criteria, 20-point final report, cross-browser regression proof, selective publish (never teammate files).

Honest limitations recorded now (so later tickets don't rediscover them):
- `security` and `seo` categories have no dedicated Edge module (Table C secondary column); coverage of those categories in an Edge orchestration is honest-zero unless EDGE-09/EDGE-02 surface relevant signals. Dashboard must not imply coverage.
- The master spec's "15 categories" is now 16 in findings.js (database added post-XB1); this doc uses the original 15 + database row explicitly (Table C note).
- Consolidated-report evidence URLs are session-scoped (/api/sessions/:id/artifacts/:artifactId); P13-7's access fix must not break the O8 download route.
- ORCH-002 (orchMatrix) fail was teammate drift on registry.js phase 7.5 — unrelated to Phase 13; do not "fix" it inside Phase 13 tickets.

---

## 8. Acceptance criteria for P13-1 (this doc)

- [x] Mapping tables exist and are grounded in code with citations (Tables A–D).
- [x] Severity mapping matches the shipped bridge (bugDetection.js:318-321).
- [x] Category counts reconciled (16 findings / 14 test-gen / 20 reporting; the "15" documented as the original list minus database).
- [x] Integration decisions D1–D7 recorded.
- [x] Gaps enumerated with owning tickets (#24990–#24997).
- [x] No code changed (documentation-only ticket).
