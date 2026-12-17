# DOM Intelligence Engine — Phase 01 Architecture and Codebase Audit (As-Built)

**Project:** QASE-2.1 · **Branch:** MANOJ @ `72c6a28` (in sync with origin/MANOJ; DEV at `b5e5bbe`) · **Date:** 2026-12-02
**Mode:** AUDIT-ONLY. No source, UI, DB, API, or package changes were made during this audit (verified: working tree clean except this report file). No tests were executed that could mutate data.
**Context:** All 14 DOM Intelligence phases are already implemented and user-approved (see `docs/dom-engine-tracking.md`, Approval Record 2026-12-02). This audit documents the **as-built** state and delivers the post-implementation architecture view, dependency map, and roadmap the Phase 01 prompt mandates. Capability tags used throughout: **Existing** (verified in code) · **Partial** · **Missing** · **Proposed** · **Not Verified**.

---

## Deliverable 1 — Existing Architecture Overview

### Technology stack (verified)

| Layer | Technology | Evidence |
|---|---|---|
| Frontend | **No framework** — vanilla ES modules + hand-rolled CSS, statically served | `public/index.html` (1,726 ln) → `public/app.js` (8,430 ln, ~40 ES-module imports); zero frontend deps in `package.json` |
| Backend | **Express 5.2.1**, single `createQaseServer`-style export | `server/app.js` (2,836 ln, ~89 inline route registrations) |
| Database | **PostgreSQL** via `pg` 8.22.0 (or JSON-file `local` mode via `QASE_RUN_STORE`) | 51 migrations `server/postgres/migrations/001…051` |
| Browser automation | **Playwright 1.62.0** + raw **CDP** (Chromium) | `server/browserEngines.js`, `server/qa/browser.js`, `server/qa/cdp/` |
| Rendering | Chromium print-to-PDF (no PDF library) | `server/reportPdf.js` |
| Eventing | in-process run bus (local) / Redis 6.2.0 (distributed) | `store.js`, `localServices.js:427 subscribeGlobal`, `redisEvents.js` |

### Project structure (major)

```
/workspace
├── public/            # ~155 files: index.html, app.js (8,430 ln), ~80 JS view modules, ~45 CSS
├── server/
│   ├── app.js         # 89 routes, auth+CSRF boundary at /api
│   ├── serviceFactory.js  # store + execution-mode selection, attach* wiring
│   ├── qa/ sqa/ founder/  # three mode engines (QA Run, SQA, Founder)
│   ├── dom/ layout/ accessibility/ functional/ dynamic/ runtime/ domIntelligence/
│   │       # the DOM Intelligence Engine phase modules (as-built)
│   ├── qa/cdp/        # CDP connection manager + domains (DOM, DOMSnapshot, CSS, …, DOMDebugger, Overlay)
│   ├── postgres/      # repositories + 51 migrations
│   ├── browserEngines.js browserPolicy.js deviceProfiles.js runRuntime.js runLifecycle.js
│   ├── bugService.js artifactStore.js report.js reportPdf.js
│   └── store.js worker.js index.js keepalive.js …
├── docs/              # dom-intelligence-engine.md, dom-engine-tracking.md, this report
└── .drytis/           # specs, memory, cred.json
```

### Major application workflows (as-built)

1. **Run creation → dispatch:** launcher (hash router `public/pageRouter.js`) → `POST /api/sessions*` → `serviceFactory.createConfiguredApplicationServices()` selects store (`QASE_RUN_STORE` local|postgres) + execution mode (`QASE_EXECUTION_MODE` local|distributed) → engine dispatched per-run (`engineForEnvironment`, `preflight{Qa,Sqa,Founder}Runtime`).
2. **Live execution:** server owns state; frontend is one SSE stream per run (`EventSource('/api/sessions/:id/events')`). Mode engines drive the QA browser; DOM Intelligence bridges attach per-phase, default OFF.
3. **Stop/cancel:** `POST /api/sessions/:id/stop` → `'run.stop_requested'` → AbortController (`record.controller.abort()`), else bridge disposal.
4. **Completion:** findings merged/deduped (`qa/findings.js`), artifacts stored (`ART-XXXXXXXX`), reports rendered (md + Chromium PDF), optional autogen (`QASE_AUTOGEN_TESTCASES`, default ON) and bug detection (`QASE_BUG_DETECTION`, default OFF) fire on the run-bus `'report'` event.

---

## Deliverable 2 — Frontend and Backend File Mapping

### Frontend

| Area | Files | Responsibility | DOM-Engine integration point |
|---|---|---|---|
| Workspace shell | `public/app.js`, `index.html` | single-page workspace, module-level `state` object, SSE | none needed (reports carry the section) |
| Routing | `public/pageRouter.js` | hash routes `#/runs`, `#/runs/:uuid`, `#/bugs`, … | none |
| QA views | `qaExecutionView.js`, `qaConversation.js`, `qaEvidenceView.js`, `qaJourney.js` | QA run UI | passive consumers of report data |
| SQA / Founder views | `sqaComplianceView.js`, `founderReviewView.js`, `founderActions.js` | mode UIs | idem |
| Coverage catalog | `public/qaScopeCatalog.js` | shared FE/BE scope options | **`{ value: 'dom-intelligence', group: 'uiux' }` at line 14** — the single UI surface; alias only, never a module enabler |
| Test cases / bugs | `testCaseView.js`, `bugsView.js` | case + bug management | review workflow UI exists for cases (Phase 11 routes) |

**Integration findings (frontend):**
- **Existing:** the `DOM Intelligence` coverage option; scope selection persisted (`scope_selection` on session) and injected into the kickoff prompt.
- **Missing (recorded honestly):** no frontend code calls the 4 DOM-scenario API routes (`grep dom-scenarios public/` → 0 hits); no UI renders `session.domIntelligence` (0 hits outside tests). The scenario review/execute workflow is **API-complete but not surfaced**. Future phase candidate, explicitly out of this audit's scope.

### Backend (DOM-Engine-relevant)

| Area | Files | Role |
|---|---|---|
| Orchestration | `server/domIntelligence/orchestration/` (registry, config, planner, context, manager, events, data, aggregate, recovery, evidence, performance; 1,806 ln) | central DOM Engine orchestrator |
| Phase engines | `server/dom/` (29 test files), `server/layout/`, `server/accessibility/`, `server/functional/`, `server/dynamic/`, `server/runtime/`, `server/domIntelligence/` (bridge, reporting, bugDetection, scenarioGeneration, api, review, execution) | per-phase capabilities |
| CDP layer | `server/qa/cdp/` (connectionManager, domEngine, domains, errors, logging) | CDP sessions, exposed as `browser.cdp` |
| Browser | `server/browserEngines.js`, `server/qa/browser.js` (658 ln, 30+ exported primitives), `server/deviceProfiles.js`, `server/runRuntime.js` | launch/context/pages/viewport/policy |
| Persistence | `server/postgres/runRepository.js` (1,885 ln), `testCaseRepository.js`, migrations 046–051 | DOM data persistence |
| Reports | `server/report.js`, `reportPdf.js`, `sqa/report.js`, `founder/report.js` | renderers with DOM Intelligence section injection points |
| Events/async | `store.js` run bus, `localServices.js subscribeGlobal`, `redisEvents.js`, `worker.js` + `postgres/executionQueue.js` | event handling, distributed execution, cancellation |

---

## Deliverable 3 — Database and API Dependency Report

### Data models (as-built)

| Migration | Entity | Persisted by | Reused by DOM Engine |
|---|---|---|---|
| 046 | `qa_dom_inspections` | `runRepository.js:1561/1594` + `dom/records.js` | inspection results (Phase 03) |
| 047 | `qa_dom_snapshots` | `runRepository.js:1617/1640` | snapshots + change detection (Phase 05) |
| 048 | `qa_dynamic_events` | `runRepository.js:1704/1744` | dynamic/SPA/animation events (Phase 09) |
| 049 | `qa_runtime_diagnostics` | `runRepository.js:1798/1834` | network/runtime diagnostics (Phase 10) |
| 050 | `test_cases` review fields (`review_status`, `reviewed_by`, `reviewed_at`, `review_note`, `dom_target`) | `testCaseRepository.js` | scenario review workflow (Phase 11) |
| 051 | `test_cases.generation jsonb` + unique active-dom-key index | `testCaseRepository.js`, `server/domCaseGenerator.js` | DOM-evidence case generation (teammate line) |

Plus reused existing entities: `sessions/runs`, `findings`, `bugs` (migration 028, `bugService.js` `BUG-XXXX`), artifacts (filesystem `.qase/artifacts/<runId>/`, `ART-XXXXXXXX`).

- **Backward compatibility:** all DOM additions are additive tables/fields; no existing table was altered destructively; local-file store mirrors the same contracts. No duplication found — the audit found **no second findings/bug/evidence system**; the DOM Engine reuses `qa/findings.js` fingerprinting, `bugService`, and `artifactStore` throughout.

### API surface (as-built)

DOM-Engine routes (`server/domIntelligence/api.js`, mounted at app.js:1054 inside the auth+CSRF boundary):
- `GET /api/sessions/:id/dom-scenarios` — list generated drafts
- `POST /api/sessions/:id/dom-scenarios` — generate from stored inspection (409 when none)
- `POST /api/test-cases/:caseNumber/review` — approve/reject/reopen (422 on bad transition)
- `POST /api/sessions/:id/dom-scenarios/execute` — run approved scenarios on the live run browser

Auth: same session auth + CSRF boundary as all `/api` routes (app.js:405). Error convention: `QASE_*` error codes, `safeErrorResponse` sanitization.

---

## Deliverable 4 — Browser Automation Architecture

**Framework (verified):** Playwright 1.62.0 with three engines — `ENGINE_IDS = ['chromium','firefox','webkit']` (`server/browserEngines.js`).

- **Launch/context/pages:** `createQaBrowser({session, allowWrites, …})` in `server/qa/browser.js` — `context()`, `openPage()`, `goto()`, `close()` (which runs `cdp.cleanupAll()`), plus ~30 interaction/evidence primitives. One browser per run, one shared CDP connection manager (`browser.cdp`, attached at browser.js:171, exposed at L655).
- **Engine + device selection:** `runtimePlan(session)` → `resolveRunRuntime` from `environmentSnapshot` + `session.engine` + `permissionScenario`; remote BrowserStack via `connectOverCDP`; device emulation via `server/deviceProfiles.js` (`DEVICE_PROFILES`, `contextOptionsFor`, desktop+mobile viewports).
- **Session reuse for DOM work:** **yes — by design.** Every DOM phase operates through the same run browser: `server/dom/cdp.js` routes CDP through `browser.cdp` when exposed; Phase 7's actor reuses the QA browser primitives; no duplicate browser engine exists.
- **CDP feasibility (Chromium-only, verified):** `CDP_DOMAINS` includes DOM, DOMSnapshot, CSS, Runtime, Page, Network, Log, Accessibility, Animation, DOMDebugger, Overlay. Non-Chromium engines take the honest unsupported path (connectionManager skips, modules skip-with-reason). **CDP is NOT supported on Firefox/WebKit in this codebase** — documented, not hidden.
- **WebDriver BiDi feasibility: NOT IMPLEMENTED / MISSING.** Case-insensitive grep for `bidi` across `server/` finds only two test comments about bidirectional DOM linkage — no protocol usage. Cross-browser CDP-equivalent coverage would be new work; Playwright's engine-neutral APIs (used by Phases 7/8's core flows) are the current cross-browser path.
- **Browser-specific limitations (verified):** Chromium is the only engine with recorded pass evidence; the webkit bundle resolves to Linux GTK MiniBrowser under Xvfb but cannot run in this container (`libgstreamer-1.0.so.0` missing — environment, not code); Firefox bundle is installed but no Phase 7 test uses it.
- **Lifecycle/concurrency/isolation risks:** one browser per run session; AbortController-based cancellation; `close()` cleans CDP contexts; concurrency bounded per run (no global pool for CDP sessions — per-run manager, which caps blast radius). Known operational risk (recorded, pre-existing): the preview-serving background service pins a worktree path that has vanished twice historically.

---

## Deliverable 5 — Existing Reusable Services

Verified reusable, and **already reused by** the DOM Engine (no duplicates found):

| Service | File | What the DOM Engine reuses |
|---|---|---|
| Browser primitives | `server/qa/browser.js` | context/pages/goto/interact/screenshot; CDP exposure |
| CDP connection manager | `server/qa/cdp/` | single pooled session per run, domain registry |
| Findings pipeline | `server/qa/findings.js` — `fingerprint()` = sha256(`detector|category|scope|selector|key`) sliced 24 hex; `mergeCandidates` dedupe | layout/a11y/functional/dynamic candidates flow through the same merge |
| Bug service | `server/bugService.js` — `BUG-XXXX`, statuses `open/in_progress/resolved/wont_fix/reopened` | Phase 12 bug gate creates `open` bugs only, never auto-resolves |
| Artifact store | `server/artifactStore.js` — `ART-XXXXXXXX`, filesystem, mode 0600 sidecar JSON | screenshots/evidence for all DOM phases; orchestrator evidence budget wraps it |
| Device profiles | `server/deviceProfiles.js` | responsive/viewport analysis (Phase 06) |
| Report builders | `report.js` / `reportPdf.js` / `sqa/report.js` / `founder/report.js` | DOM Intelligence section injection (report.js:192, reportPdf.js:246, sqa:108, founder:148) |
| Run event bus | `store.js` + `subscribeGlobal` | autogen + bug-detection subscribe to `'report'` event |
| SSRF/policy layer | `server/browserPolicy.js` (536 ln; `evaluateNavigation`, `evaluateRequest`, `classifyDestructiveAction`, private/reserved address blocking) | all DOM navigation/interaction goes through the same policy |

**Areas where duplicate implementation must be avoided (and was):** browser launching, CDP connections, findings, bugs, evidence storage, report rendering, scope catalog, device profiles. The audit found no second implementation of any of these.

---

## Deliverable 6 — Fourteen-Phase Dependency Map (as-built)

| Phase | Area | Status (as-built) | Depends on | Reuses | Key risks / notes |
|---|---|---|---|---|---|
| 01 | Audit | **Existing** (this report; earlier recon + ledger) | — | docs, specs | keep ledger current |
| 02 | Browser connection & mgmt | **Existing** (Chromium); firefox/webkit launch support **Existing, Not Verified** in runs | — | playwright | CDP Chromium-only; BiDi **Missing** |
| 03 | DOM inspection | **Existing** | 02 | `browser.cdp`, dom/cdp.js adapter | — |
| 04 | Shadow DOM, frames, nav | **Existing** | 03 | `dom/frames.js`, `dom/shadow.js`, `settle.js` | same-URL iframe dedup covered |
| 05 | Snapshot & change detection | **Existing** | 03 | DOMSnapshot domain, fingerprint/compare | 20k-node/2MB honest caps |
| 06 | CSS & layout | **Existing** | 03 | CDP CSS, pixelmatch/pngjs | CDP fast-path Chromium-only |
| 07 | Accessibility | **Existing** | 03 | axe-core injection | — |
| 08 | Interaction testing | **Existing** | 03 | QA browser primitives, actor (never `force:true`) | Chromium-verified only |
| 09 | Dynamic DOM & animation | **Existing** | 03 | MutationObserver, CDP Animation | `ad46c70` lag fix not on DEV (ledger) |
| 10 | Network & runtime | **Existing** | 02 | Network/Log domains, collector masking | — |
| 11 | AI test generation | **Existing** | 03, 08 | `qa/models.js` LLM config, test_cases | approval workflow enforced |
| 12 | Bug detection & evidence | **Existing** | 05–10 outputs | findings fingerprint, bugService, artifactStore | bug gate requires evidence/severity |
| 13 | Reporting & QASE integration | **Existing** | all | report builders, scope catalog | section renders only when stash exists |
| 14 | Security/perf/deployment | **Existing** | cross-cutting | browserPolicy, budgets, default-OFF flags | see Deliverable 9 |

**Implementation sequence (as actually executed):** 01 → 02 → 03 → 04 → 05 → 06/07 → 08 → 09 → 10 → 11 → 12 → 13 → 14, matching the ledger's phase history. No phase-completion circular dependencies found.

---

## Deliverable 7 — Proposed DOM Engine Architecture (as-built)

The 15 proposed components from the prompt map onto the as-built system as follows — **proposed, evaluated, and now existing** (no duplicates created):

| # | Proposed component | As-built home | Communication / session sharing |
|---|---|---|---|
| 1 | DOM Engine Orchestrator | `domIntelligence/orchestration/manager.js` (+ registry/config/planner) | per-run instance; null-object when disabled |
| 2 | Browser Connection Manager | `qa/browser.js` + `qa/cdp/connectionManager.js` | one browser + one pooled CDP manager per run; `browser.cdp` |
| 3 | CDP / BiDi integration layer | `qa/cdp/domains.js` + `dom/cdp.js` adapter (CDP only; **BiDi Missing**) | adapter routes through `browser.cdp`, fallback path |
| 4 | DOM Inspection Engine | `dom/` (inspection, extract, classify, properties, selectors) | shared per-run context |
| 5 | Shadow DOM & frame inspector | `dom/shadow.js`, `dom/frames.js` | part of inspection pass |
| 6 | DOM Snapshot Manager | `dom/snapshotEngine.js`, `snapshotBridge.js` | bridge → orchestrator `phaseCompleted` |
| 7 | Change Detection Engine | `dom/fingerprint.js`, `compare.js`, `changeClassify.js`, `diffReport.js` | consumes snapshots |
| 8 | CSS & Layout Analyzer | `server/layout/` (12 modules) | CDP CSS + in-page; candidates → findings merge |
| 9 | Accessibility Analyzer | `server/accessibility/` (9 modules, axe-core) | idem |
| 10 | Interaction Testing Engine | `server/functional/` (20 modules) | QA browser actor; approved scenarios only |
| 11 | Dynamic DOM & Animation Monitor | `server/dynamic/` (33 modules) | MutationObserver + CDP Animation |
| 12 | Network & Runtime Monitor | `server/runtime/` (collector/correlate/classifier) | Network/Log domains + page events |
| 13 | AI Test Case Generator | `domIntelligence/scenarioGeneration.js` → review/execution | LLM via existing models.js; drafts→approval gate |
| 14 | Bug Detection & Evidence Manager | `domIntelligence/bugDetection.js` + orchestration/evidence.js | run-bus `'report'` event; ≥3-source correlation rule |
| 15 | Reporting & QASE Integration Layer | `domIntelligence/reporting.js` + report builders | renders from `session.domIntelligence` only |

**Data flow (verified):** engine cycle → per-phase bridge (existing, default OFF) → `domIntel.phaseCompleted(moduleId, report)` → orchestrator normalizes to canonical outcome → aggregate (`session.domIntelligence`) → report section (all four builders) → bug detection on `'report'` event from stored phase reports (`session.domIntelPhaseReports`). Shared DOM data: orchestration `data.js` (one extraction per kind per navigation, TTL, credential redaction). Standardized results: canonical status vocabulary `completed / partially completed / failed / skipped / cancelled` + honest not-reached reasons.

**Integration without disruption (verified):** every module default OFF; with all flags off, reports byte-identical (pinned by `domIntelligenceBridge.test.js` + `phase12.browser.test.js`); UI untouched except one catalog option.

---

## Deliverable 8 — Library and Compatibility Assessment

| Library | Version | Status | Usage | Assessment |
|---|---|---|---|---|
| playwright | 1.62.0 | **Existing, used** | engines, reportPdf, browser tests | pinned; Chromium verified, Firefox installed-but-unverified for phase flows, WebKit env-broken |
| axe-core | 4.10.2 | **Existing, used** | `accessibility/axe.js` injects `axe.min.js` | file-read injection, no network fetch |
| pixelmatch | 5.3.0 | **Existing, used** | `layout/visual.js` | visual baseline comparison |
| pngjs | 7.0.0 | **Existing, used** | `layout/visual.js` | PNG decode for pixelmatch |
| express | 5.2.1 | **Existing, used** | app.js | — |
| pg | 8.22.0 | **Existing, used** | repositories | — |
| redis | 6.2.0 | **Existing, used** | distributed eventing only | requires `rediss://` in production |
| sharp | — | **Not installed** | — | intentionally avoided (Chromium covers rendering; no need found) |
| p-limit | — | **Not installed** | — | concurrency bounded by orchestration waves/recovery instead |
| zod | 4.6.7 (lock) | **Transitive only — not imported by QASE code** | pulled by `@cleanslate/sdk` | **finding:** the prompt's "reuse Zod" assumption doesn't hold in code |
| WebDriver BiDi | — | **Missing** | — | no usage anywhere; cross-browser CDP-parity would need it or stay Playwright-neutral |

Licensing/maintenance: all used libraries are permissive-licensed (Apache-2.0/ISC/MIT family) and actively maintained; no license conflicts identified. No packages were installed, upgraded, or removed during this audit.

---

## Deliverable 9 — Risk and Limitation Report

1. **Flag-level drift (real, verified):** four registry/doc-declared flags that no runtime code honors —
   - `QASE_{QA,SQA,FOUNDER}_DOM_INSPECTION` (registry) — inspection actually runs unconditionally inside the functional engine; api.js's 409 message even cites a plural spelling that exists nowhere.
   - `QASE_SQA_BUG_DETECTION` / `QASE_FOUNDER_BUG_DETECTION` (registry) — dead; only `QASE_BUG_DETECTION` gates attachBugDetection, regardless of mode.
   - `QASE_TEST_CASE_AUTOGEN` (registry + docs table) — actual enablement flag is `QASE_AUTOGEN_TESTCASES` (default ON).
   - The orchestrator's `coverage` parameter is never passed by any engine (dead parameter; the `dom-intelligence` scope value is a prompt alias only).
   These are configuration-ergonomics defects, not functional breaks — but they violate the audit-quality rule "do not report an implementation as existing unless verified", so future phases should either wire them or remove them from the registry/docs.
2. **Browser coverage risk:** Chromium is the only engine with recorded pass evidence; Firefox untested for phase flows; WebKit cannot run in this container. CDP-dependent capabilities are structurally Chromium-only.
3. **`ad46c70` delivery-lag fix not on DEV** (ledger Phase 09 note) — dynamic-engine stuck-state misclassification risk on DEV.
4. **Frontend gap:** the 4 DOM-scenario routes have no UI surface; `session.domIntelligence` is not rendered live. API-complete, UI-absent.
5. **Performance/storage:** snapshot caps (20k nodes / 2 MB), artifact budget (60/24 MB), event ring (2000) all enforced in code — adequate for current scale; no horizontal concurrency control beyond per-run isolation.
6. **Security/privacy:** masking verified (runtime collector, data manager); private-network blocking via browserPolicy; `QASE_BROWSER_ALLOWED_PRIVATE_HOSTS` escape hatch carries literal preview host (pre-existing WARN, carried).
7. **Operational:** preview service worktree pin has failed twice historically (tickets #20989/#22033); node --test wall-clock cancellations in long browser suites are an artifact of the runner, not the code.
8. **Impact on existing QASE functionality:** none when flags are OFF (byte-identical, pinned by tests); when ON, modules are fire-and-guarded and isolated (failure skips dependents, never aborts the run).

---

## Deliverable 10 — Implementation Roadmap (post-implementation view)

The 14 phases are implemented and approved. Recommended sequence for **future** (post-audit) work, in priority order:

1. **Flag consolidation (small, high value):** honor or remove `QASE_*_DOM_INSPECTION`, `QASE_SQA/FOUNDER_BUG_DETECTION`, `QASE_TEST_CASE_AUTOGEN`; decide the orchestrator `coverage` parameter's fate. Requires Phase 01 (this audit) only.
2. **Frontend surfacing of Phase 11 workflow (medium):** UI for dom-scenarios list/review/execute + live `session.domIntelligence` panel; strictly additive views, reusing existing view-module conventions.
3. **Port `ad46c70` to DEV (small):** cherry-pick the delivery-lag tolerance fix.
4. **Firefox verification matrix for Phase 7/8 (medium, optional):** engine-parameterized E2E; no code change expected, only evidence.
5. **WebDriver BiDi (large, optional):** only if true cross-browser CDP parity becomes a requirement; Playwright-neutral paths already cover the core.
6. **Production deployment (explicit user decision):** env-flag enablement + infra gate; not started.

Testing approach for each future item: same as this project's convention — unit + integration per module, browser-gated E2E with `QASE_RUN_BROWSER_TESTS=1`, honest skip/fail reporting, reviewer + infra_verifier before Done, publish to MANOJ + merge to DEV.

---

## Compliance Statement (Mandatory Restrictions)

Verified: no source/UI/DB/API/package modified; no tests executed that could mutate data (only read-only greps, file reads, and git queries); no assumptions reported as facts — every claim above cites a file path, function, route, migration, or lockfile entry; unresolved items (Firefox evidence, BiDi absence, flag drift, frontend gap) are tagged and listed, not hidden.

*Audit report authored under ticket #22398. Not committed — awaiting review and approval. Per the STOP CONDITION, no Phase 02 work will begin without explicit user approval.*
