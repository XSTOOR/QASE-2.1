# Phase 10N — Microsoft Edge Network & Runtime Validation Engine

**Completion Report** · Project QASE-2.1 · Branch `MANOJ`
**Spec set:** `.drytis/specs/phase10n-p1-integration.md`, `phase10n-p2-monitoring.md`, `phase10n-p3-issues.md`, `phase10n-p4-dashboard-e2e.md`
**Execution engine version:** 1.0.0 (28-step cycle, 6 execution modes)

This report documents what was built, how it was verified, and what it honestly cannot do. Every capability claim below is backed by a test file that ran green in this session on a real Microsoft Edge session — nothing here is simulated or claimed from a stale mark.

---

## 1. Architecture decision (the governing constraint)

Phase 10N was audited before any code was written. Two runtime monitoring layers already existed:

1. **QA-mode live monitor** — `server/qa/runtimeDiagnostics.js` + `runtimePolicy.js` (interaction-anchored verdicts, approved-body contracts, HMAC fingerprints), plus `server/qa/navigationDiagnostics.js`.
2. **Phase 10 passive harvest** — `server/runtime/` (inPageCollector, collector, classifier, correlate, requestLifecycle, securityClasses, providerMonitor, engine).

**Phase 10N added the spec's missing surfaces on top of those layers — it did not create a third one.** The new `server/networkRuntime/` modules reuse the existing Playwright browser management (`server/qa/browser.js`), the existing in-page collector (with new opt-in probes), the existing diagnostics masking pipeline, the existing artifact store, and the existing QA run orchestration. The engine is wired into `server/qa/engine.js` as a finally-block cycle, fire-and-guarded: it never changes the host run's outcomes.

## 2. What was built, module by module

### 2.1 QA Run category + scope selection (#24353/#24408)

- New top-level QA Run category **"Microsoft Edge Network & Runtime Validation"** with **20 subcategories** (`public/networkRuntimeScope.js`, single definition; `server/networkRuntime/scope.js` re-exports it for server code).
- `networkRuntimeSelection` persisted end-to-end: API admission (`server/app.js`), store + PostgreSQL repositories (`server/store.js`, `server/postgresServices.js`, `server/postgres/runRepository.js`, `matrixRunRepository.js`), migration **064_network_runtime_selection.sql** (additive jsonb columns on `qa_runs` and `matrix_runs`).
- Launcher UI: `#qa-network-runtime-modules` — 20 subcategory checkboxes in `public/index.html`, wired in `public/app.js`.
- Scope semantics: empty selection or all-20 → undefined = full scan; unknown ids dropped (whitelist); JSON-tolerant input.
- Report coverage blocks in `report.js` / `reportPdf.js`.
- **Regression guard added later (see §5):** the category is *engine-side* — `ENGINE_SIDE_SCOPE_VALUES` in `public/qaScopeCatalog.js` keeps it out of the agent kickoff message so legacy full-sweep behavior is unchanged.

### 2.2 Execution engine (#24354/#24409)

`server/networkRuntime/executionEngine.js` (613 lines):

- **6 execution modes:** `full-scan`, `selected-categories`, `runtime-only`, `individual-request`, `api-validation`, `regression`.
- **28-step cycle** with per-step status (completed / skipped-with-reason / failed), a verified teardown step that confirms the in-page monitor is disposed and the CDP session detached.
- **Configurable, env-overridable thresholds** (`resolveRuntimeOptions`): monitoring duration (default 8 s), request timeout (15 s), slow-resource/slow-response (1500 ms), large-resource (1.5 MB), LCP (2500 ms), FCP (1800 ms), CLS (0.1), INP (200 ms), max events (2000), stream duration (5 s).
- **Opt-in gating:** `QASE_NETWORK_RUNTIME_VALIDATION === 'true'` (env key registered, default ON in this workspace but OFF in fresh environments) **AND** the run's scope selection includes `network-runtime`.
- Runs on the host run's real browser session — an Edge session when the run selects the Edge category; the brand recorded in the report is taken from the actual launch, never assumed.

### 2.3 Web vitals + resource sizes (#24355/#24410)

`server/networkRuntime/webVitals.js`:

- **FCP, LCP, CLS, INP** via buffered PerformanceObservers — each metric marked `lab: true` (lab vs field honestly distinguished; these are lab measurements from a driven session).
- **INP honesty rule:** no interaction → "not collected — no interaction" rather than a fabricated zero.
- `classifyWebVitals` (threshold-based warnings) and `analyzeResourceSizes` (transferSize/decodedBodySize/durationMs vs thresholds, duplicate downloads counted via repeated-URL analysis).
- Resource URL masking: origin + pathname only, query stripped before persistence.

### 2.4 WebSocket + streaming lifecycle (#24356/#24411)

- `server/networkRuntime/websocketMonitor.js`: classification over the **existing** `page.on('websocket')` listener surface in `server/qa/browser.js` — no duplicate listeners added. Captures close codes (e.g. 1008 policy), socket counts, failed handshakes. **Frames are counted, never payloads.** No auth tokens or payloads are stored.
- `server/networkRuntime/streamingMonitor.js`: `text/event-stream` and long-lived response detection; open streams are recorded as open (never treated as timeouts); error vs natural termination distinguished.

### 2.5 API response validation (#24357/#24412)

`server/networkRuntime/apiValidation.js`:

- Validates **explicitly configured expectations only** (`apiExpectations`): status, content-type, bounded JSON parse (≤ 32 768 bytes), optional JSON schema shape checks.
- **Bodies are never stored** — only validation verdicts. No full-body capture, ever.
- Engine step 24.5; results surface as `report.apiValidation`.

### 2.6 Issue classification + severity (#24358/#24413)

`server/networkRuntime/issueClassifier.js`:

- `nr-`-prefixed issue ids, fingerprint-based dedup, 22 issue categories (`ISSUE_CATEGORIES`), severity ∈ {critical, high, medium, low, info}.
- **Impact-based severity, never blanket rules:** HTTP 5xx → medium (page may still function); 401/403 excluded as expected auth behavior; 429 → medium; cancellations → informational (intentional, not a failure); handled rejections → informational.
- Correlation to DOM/interaction findings carries verified/probable confidence with no duplicates (reuses the Phase 10 confidence layer).

### 2.7 Evidence + request rerun (#24359/#24414)

- `server/networkRuntime/evidenceRerun.js` + `rerunApi.js`: `POST /api/sessions/:id/network-runtime/rerun` re-drives a single recorded request on a **fresh real Edge page** (`createQaBrowser({allowWrites:false})`), **GET/HEAD only**, then appends a rerun cycle linked by `rerunOf` to the original. Live-verified (rerun cycle persisted to `.qase/sessions.json`).
- Evidence artifacts flow through the existing `artifactStore.js` (`.qase/artifacts/<runId>/`, `ART-` ids) into the QASE evidence repository — no separate storage path.

### 2.8 Dashboard — 21 metrics (#24360/#24426)

`public/networkRuntimeDashboard.js`:

- `computeNetworkRuntimeDashboard(session)` — returns null when there are no cycles (never fabricated data); 21 canonical metrics (`NETWORK_RUNTIME_METRICS`): requests observed/successful/4xx/5xx/redirects/cancelled/slow/failed, failed JS/CSS/image/font resources, console errors, exceptions, rejections, CORS observations, mixed-content, WebSocket failures, API validation failures, performance warnings, Critical/High issues.
- Rerun cycles counted separately from primary cycles; monitor limitations derived from the real monitor status shape.
- Renders as a card in the run workspace (`appendNetworkRuntimeDashboardCard`), folded into the session via the `network-runtime-report` SSE event.

### 2.9 Findings panel + status lifecycle (#24361/#24430)

- `public/networkRuntimeFindings.js`: flattens cycles (dedup by issue id), folds rerun metadata, drops unmatched-fingerprint rerun issues, attaches statuses. Filter bar (severity + category + status), severity badges, evidence links, XSS-safe rendering (textContent only).
- `public/networkRuntimeIssueStatuses.js` + `server/networkRuntime/issueStatusApi.js`: statuses **Open / Fixed / Ignored / Requires Revalidation**; `PATCH /api/sessions/:id/network-runtime/issues/:issueId/status` (unknown issue → 404, invalid status → 422, conflict → 409), persisted via `services.runs.commit` with a `network-runtime-issue-status` SSE event.

### 2.10 E2E verification matrix (#24441)

`server/networkRuntime/phase10nMatrix.edge.browser.test.js` — 5 tests, all green on **real Edge**:

1. Full §16 classification ledger (200s via summary counts; 4xx/5xx records; 429 never Critical; 401/403 excluded; DNS failure `net::ERR_NAME_NOT_RESOLVED`; missing JS/CSS/image/font; failed dynamic import; uncaught exception; unhandled rejection; handled rejection informational; cancellation informational).
2. Secrets masked across every persisted channel.
3. CORS browser-observable only — real second origin (port 3318, no `Access-Control-Allow-Origin`) produces a cors-observation from the browser's actual refusal (`net::ERR_FAILED`); no fabricated header claims.
4. Slow + duplicate performance bands (latency, transfer size, repeat downloads).
5. `peek()` non-destructive drain semantics regression (the in-page collector's `read()` drains buffers — early reads must not starve the final drain).

Fixture surface added: `/phase10n-matrix`, `/phase10n-vitals`, `/phase10n-sse`, `/phase10n-ws`, `/api/large`, `/api/sse`, plus a second WebSocket endpoint that closes with code 1008.

## 3. Centralized sensitive-data masking (before persistence)

Masking is centralized in the existing diagnostics redaction pipeline (`server/qa/engine.js` `redact()` + `server/runtime/collector.js` + `inPageCollector.js`) and applies **before anything is persisted**. Verified by the matrix test: records, issues, webVitals, and evidence channels are scanned for token-like literals, secrets, and credentials — all clean. WebSocket payloads and response bodies are never captured in the first place (a stricter guarantee than masking). URL masking keeps origin + pathname only.

## 4. Real Edge, never simulated

- The engine runs on the branded local Edge binary (`/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge`) launched through the existing Playwright browser management (`chromium.launch({executablePath})` in `server/qa/browser.js`) — the same path production runs use.
- CDP sessions are created per-page (`page.context().newCDPSession`) and **detached in the engine's verified teardown step** — no leaked CDP sessions.
- All browser-gated tests ran with `QASE_RUN_BROWSER_TESTS=1` and the real binary; zero simulated paths exist in the engine.

## 5. Regressions found and fixed during verification (honest record)

1. **Kickoff full-sweep regression (critical):** adding `network-runtime` (and the pre-existing `edge-dynamic`) to `QA_SCOPE_OPTIONS` broke `buildQaKickoffMessage`'s full-sweep heuristic — a legacy 9-category scope selection started producing an agent kickoff message instead of null. Fixed with `ENGINE_SIDE_SCOPE_VALUES` (engine-side categories are excluded from the agent kickoff, like DOM module scopes); tests locked the semantics (`public/qaLauncher.test.js`, `public/qaScopeCatalog.test.js`).
2. **Unhandled-rejection misclassification on Edge:** Edge's rejection message text differs from Chrome's `Uncaught (in promise …)`, so the server classifier missed it. Fixed in `server/runtime/collector.js` to honor the in-page collector's `rejection`/`handled` flags; added `handled-rejection` record kind (informational).
3. **CORS refusal text:** `classifyCorsFromFailures` only matched TypeError/NetworkError text; Edge/Chromium reports `net::ERR_FAILED`. Fixed in `server/runtime/securityClasses.js`.
4. **Drain-starvation bug:** the in-page collector's `read()` has drain semantics; execution engine steps 22/24 read early and emptied the buffers before step 25's official drain (empty resourceSizes, requests:0, missing slowApi observations). Fixed with a non-destructive `peek()`; regression test added.
5. **Rerun persistence defect (latent):** `rerunApi.js` called `services.runs.save()` which doesn't exist on either runStore — rerun cycles were never persisted. Fixed to the awaited `services.runs.commit`; live-verified end to end.
6. **Two earlier session defects** (recovered after a session break): a lost `qa/engine.js` networkRuntime wiring recovered from a stash; `navigationDiagnostics.js` reconstructed from its call-site contract and validated by its test suite; a `normalizeApiExpectation` import restored.

## 6. Test evidence (this session, all green)

| Suite | Location | Result |
|---|---|---|
| §16 E2E matrix (real Edge) | `server/networkRuntime/phase10nMatrix.edge.browser.test.js` | 5/5 |
| Execution engine, real Edge | `server/networkRuntime/executionEngine.edge.browser.test.js` | 8/8 |
| networkRuntime unit sweep | `server/networkRuntime/*.test.js` (scope, engine, classifier, websocket, vitals, apiValidation, issueStatus, rerun, streaming) | 82/82 |
| Dashboard + findings + statuses (frontend) | `public/networkRuntimeDashboard.test.js` (7) + `public/networkRuntimeFindings.test.js` (9) | 16/16 |
| Issue status API | `server/networkRuntime/issueStatusApi.test.js` | 7/7 |
| Scope catalog regression | `public/qaLauncher.test.js`, `public/qaScopeCatalog.test.js` | 18/18 |
| Phase 10 runtime (chromium) | `server/runtime/phase10*.browser.test.js` | 10/10 |
| Phase 10 runtime (Safari/WebKit) | `server/runtime/*.webkit.browser.test.js` | 8/8 (gates on) |
| server/runtime unit + integration | `server/runtime/*.test.js` | 115 pass |
| QA engine integration | `server/qa/engine.integration.test.js` | 9/9 (full suite) |
| QA unit suites | `server/qa/*.test.js` (non-integration) | 308 pass |
| Public unit suites | `public/*.test.js` (all 665) | 665 pass |
| Migrations | `server/postgres/migrations.test.js` | 5/5 |

Chrome and Safari DOM functionality are untouched: the DOM engine suites, the Safari/WebKit matrix, and the whole public suite all pass with the Phase 10N changes in place. The QA engine integration suite — which exercises the full run pipeline including the new finally-block cycle — passed 9/9.

## 7. Honest limitations (not claimed capabilities)

1. **Out-of-scope steps are skipped, not fabricated.** A selected-categories run that excludes performance skips steps 22–24.5 and records `webVitals: null` ("not collected") — by design, never a zero.
2. **INP requires interaction.** A driven session with no interaction reports "not collected — no interaction". No synthetic interaction is invented to produce a number.
3. **CORS is browser-observable only.** The engine reports what the browser actually refused (network refusal after the fetch). It does not inspect server-side CORS configuration and never claims a header it did not observe.
4. **No response bodies.** API validation stores verdicts only (bounded parse, no persistence). WebSocket frames are counted, never captured. This is stricter than the masking requirement.
5. **API schema validation is expectation-driven.** Schemas are checked only when a run configures `apiExpectations`; the engine never guesses an API's schema.
6. **Web vitals are lab data.** FCP/LCP/CLS/INP from a driven headless Edge session are marked `lab: true` and are not field (RUM) data.
7. **Reruns are GET/HEAD only.** Non-idempotent verbs are deliberately not re-driven against a live target.
8. **`/api/hang` timeouts** (server never responds at all) can be under-captured when the page navigation itself completes first — the slow-response observation surface relies on the in-page collector's latency measurement, and a request that never resolves before the monitoring window closes is reported through the failure channel, not the timing channel. Documented as a known edge case.

## 8. Rollback / invasiveness

- Every new surface is additive and opt-in: engine-side scope category, env-gated cycle (`QASE_NETWORK_RUNTIME_VALIDATION`), additive DB columns (migration 064), new API routes (`/rerun`, issue status PATCH) that only touch `networkRuntimeIssueStatuses` state.
- With the scope category unselected and the env gate off, runs are byte-identical to pre-Phase-10N behavior (pinned by the kickoff-regression tests and the engine integration suite).
- No changes to Chrome or Safari DOM engine paths; no existing route contracts changed.

## 9. Board tickets

Phase 10N was executed across ticket sets #24353–#24363 (original plan), #24408–#24418 and #24426/#24430 (recreated after a board visibility anomaly — the tickets exist and moved, but `list_board_tickets` cannot enumerate them; progress was tracked in `.drytis/memory/phase10n-progress.md` as well), and #24441/#24446 (final verification matrix + this report).

*Report written under ticket #24446. All counts above were re-run in this session; nothing is copied from a stale mark.*
