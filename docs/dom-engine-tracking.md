# DOM Intelligence Engine — Central Implementation Tracking Ledger

**Project:** QASE-2.1 · **Branch:** MANOJ (HEAD `af51229`, in sync with origin/MANOJ; merged to DEV as `61cc1ed`)
**Governance:** PROMPT 00 (roadmap + rules) / PROMPT 01 (phase approval and execution control)
**Status vocabulary:** Not Started · In Progress · Partially Completed · Blocked · Completed · Verified

## Approval Record

**All 14 phases approved by the user on 2026-12-02** (PROMPT 01 Step 15 gate): "approval gate for All 14 phases built and continue board tickets #22033–#22039, plus the pre-orchestrator phase tickets".

Fresh verification executed at the approval gate (this session, on `af51229`; browser E2E run with `QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1 NODE_ENV=test` on real Chromium):

| Suite | Tests | Pass | Fail | Skipped (browser-gated) |
|---|---|---|---|---|
| domIntelligence (bridge, reportSurfaces, bugDetection, scenarioGeneration, api) | 58 | 58 | 0 | 0 |
| orchestration | 26 | 26 | 0 | 0 |
| accessibility + layout (unit) | 47 | 47 | 0 | 0 |
| runtime (unit) | 19 | 19 | 0 | 0 |
| dom (inspection, snapshot, change detection) | 223 | 201 | 0 | 22 |
| functional (interaction testing) | 171 | 123 | 0 | 48 |
| dynamic (SPA/animation) | 174 | 174 | 0 | 0 |
| domIntelligence browser E2E (phase12 + domIntelligence) | 4 | 4 | 0 | 0 |
| **Total** | **722** | **652** | **0** | **70** |

Zero failures. Skips are browser-gated tests requiring the `QASE_RUN_BROWSER_TESTS=1` env; the E2E rows above were executed with the gate open. With this evidence, every phase's Verified status is now backed by both the original phase verification and this approval-gate re-verification.

This is the single authoritative tracking document required by PROMPT 00 ("maintain one centralized implementation tracking document") and PROMPT 01 Step 8/10. Architecture documentation lives separately in `docs/dom-intelligence-engine.md`; this ledger records **what was built, changed, tested, with what evidence, and under which approval**.

Approval trail: each phase was executed under its board ticket (the board IS the approval, per the agreed workflow) and verified with actual test runs before being moved to Done. Tickets: #22033 (Phase A: CDP + runtime), #22034 (Phase 5 layout), #22035 (Phase 6 a11y), #22036 (Phase 10 AI generation), #22037 (Phase 11 bug detection), #22038 (Phase 12/13 integration + reporting), #22039 (publish/merge), #22323 (this ledger). Pre-orchestrator phases #21545–#21550 (Phase 3), #21659–#21664 (Phase 4), #21786–#21791 (Phase 7), #21827–#21832 (Phase 8).

Roadmap mapping note: the original 12-phase plan and the later 14-phase roadmap describe the same build; the 14-phase numbering splits Shadow DOM/frames/navigation (04) from snapshots (05) and calls the final phases 13 (reporting) and 14 (security/performance). The ledger below uses the 14-phase numbering.

---

## Phase 01 — Audit and Implementation Recon

**Status: Completed** (analysis deliverable; no production code by design)
- Objective: map the existing QASE codebase, verified capabilities, and gaps before any phase work.
- Deliverables: recon memory `dom-engine-12-phase-recon-35f1535.md`, plan memory `dom-intelligence-12phase-plan.md`, specs under `.drytis/specs/` (dom-intelligence-scope, phase-1-2-9-foundation, phase-5-layout, phase-6-accessibility, phase-10-11, phase-12-integration).
- Key findings recorded: Phase 2 CDP complete; Phases 3/4/7/8 exist verified; 5/6 missing (axe-core/sharp/pixelmatch/p-limit not installed); dual CDP layers needing consolidation; security layer mature (`browserPolicy.js`, `untrustedContent.js`); next migration 049.
- Tests: none (no code). Evidence: recon memory + specs cited above.
- Approval: covered by the plan agreed before ticket creation.

## Phase 02 — Browser Connection & Management (CDP)

**Status: Verified**
- Existing and reused: `server/qa/cdp/` (connectionManager, domEngine, domains, errors, logging), wired into `qa/browser.js` as `browser.cdp` (teammate work, 58/58 tests at recon).
- New (#22033): `DOMDebugger` + `Overlay` added to `CDP_DOMAINS` in `server/qa/cdp/domains.js`; dual-layer consolidation — `server/dom/cdp.js` now routes send/subscribe/unsubscribe through `browser.cdp` when exposed, legacy self-managed CDP path as fallback; non-Chromium engines honestly skip CDP.
- Tests: `server/qa/cdp/` 58/58; `server/dom/cdpConsolidation.test.js` 7/7 (recorded during #22033 verification).
- DB: none. APIs: none new.
- Evidence: ticket #22033; commit line 9901e83-phase work carried into `528447b`; reviewer PASS + infra_verifier PASS recorded for #22033.
- **Phase 02 full build (#22408–#22411, 2026-12-02): Status Verified.** Connection layer completed on top of the existing browser architecture (no duplicate managers): `server/qa/connectionConfig.js` (7 validated env keys: QASE_CDP_COMMAND_TIMEOUT_MS/MAX_RETRIES/RETRY_BASE_DELAY_MS/MAX_SESSIONS, QASE_BROWSER_HEALTH_INTERVAL_MS default OFF/TIMEOUT_MS/SHUTDOWN_TIMEOUT_MS), `server/qa/browserHealth.js` (8-status vocabulary, CDP mapping, opt-in bounded poll, never throws), `server/qa/connectionResult.js` (orchestrator contract, honest capabilities — CDP Chromium-local only, BiDi unsupported with Playwright 1.62.0 evidence, never claimed for Firefox/WebKit), `server/qa/recovery.js` (bounded recovery guidance; destructive ops never retried; new session ≠ continuation). browser.js additive exports: pages()/connectionInfo()/health/recover; pinned idempotent close() with cleanup-failure recording; closeBounded honoring shutdown timeout. Tests: unit 39/39; real Chromium 10/10 (idempotency, shared-browser protection, multi-tab registry, CDP attach/detach/reconnect, health); real Firefox 7/7 (honest CDP-unsupported verdict); WebKit honestly skipped (env libgstreamer). Regression 906 tests, 0 failures. Evidence: tickets #22408–#22411, reviewer PASS 10/10 ×2, infra_verifier PASS (env-key materialization fixed by container restart), `docs/dom-engine-phase02-report.md`.

## Phase 03 — DOM Inspection Engine

**Status: Verified** (implemented pre-orchestrator) — **enhanced & re-verified** (Phase 03 enhancement tickets #22426–#22430, 2026-12-02)
- Modules: `server/dom/` (inspection.js INSPECTION_VERSION '1.0.0', extract/classify/properties/filter, selectors.js with GENERATED_CLASS regex + validateSelectors, diagnostics, frames.js + shadow.js + settle.js, engine.js, 24 modules).
- DB: migration `046_dom_inspections.sql` (table `qa_dom_inspections`); `runRepository` persist/listDomInspection.
- Matrix bugs fixed during verification: password value leakage, same-URL iframe collapse, shadow records not joined.
- Tests: 15-scenario matrix 16/16, unit 96/96 (recorded at completion).
- Evidence: tickets #21545–#21550 (+#21648); MANOJ commit `9901e83`; DEV merge `bc84e37`.

### Phase 03 enhancement (DOM Intelligence Engine request, tickets #22426–#22430)

**Status: Completed — Verified** (all suites green; final report `docs/dom-engine-phase03-report.md`)
- #22426 Document facts + metadata contract: `probeDocument` (doctype/title/readyState/real URL), payload `document` + `metadata` sections with browser/viewport/lifecycle from the Phase 02 connection result.
- #22427 Fingerprints on inspection records: NEW `inspectionFingerprint.js` (Phase 4 algorithm shape over inspection records, collision detection); real bugs fixed — hashed ids earning 'high' confidence; siblingCounts never populated (the :nth-of-type branch was unreachable).
- #22428 Six-status selector vocabulary: NEW `selectorStatus.js` (valid-unique / valid-multiple / invalid / unstable / unsupported / not-verified); **XPath validation counts now consumed** (previously collected and discarded); migration `052_dom_selector_status.sql` (additive: fingerprint/confidence/selector_statuses columns, gen_random_uuid() defaults on the five DOM tables fixing a real insert off-by-one, 046 status CHECK widened); record model requires `selectorStatuses`; payload gains `selectorStatusSummary`; diagnostics branch on the statuses; O(n²) validator loop fixed.
- #22429 Cancellation + closed shadow + frames: `signal` checked between phases and inside the frame loop (partial records preserved, honest 'cancelled' status); closed shadow roots reported as inaccessible (custom-element heuristic, never bypassed) with a genuine `attachShadow({mode:'closed'})` real-browser test; frame records enriched with cssSelector + frameId; INSPECTION_STATUS gained cancelled/unsupported additively.
- #22430 Engine integration: NEW `inspectionFlags.js` — the registry's `QASE_{QA,SQA,FOUNDER}_DOM_INSPECTION` flags are now REAL ('true' → standalone read-only inspection pass in all three engines; 'false' → honest degradation; unset → inherit); api.js error message fixed (cited a nonexistent plural); env keys registered (ids 56682–56684).
- Tests (actual): dom 275 (253 pass / 0 fail / 22 browser-gated), real-Chromium 26/26, matrix 16/16, functional 171 (123/0/48), sqa 12/12, founder 10/10, postgres 64/64, qa connection units 40/40.
- Evidence: tickets #22426–#22430; report `docs/dom-engine-phase03-report.md`; uncommitted on MANOJ at time of record (publish on authorization per governance).

## Phase 04 — Shadow DOM, Frames & Navigation

**Status: Verified** (delivered inside the Phase 3 module set)
- Modules: `server/dom/frames.js` (frame tree traversal, same-URL iframe dedup), `server/dom/shadow.js` (shadow root piercing, records joined), `server/dom/settle.js` (navigation/settle detection).
- Tests: covered by the Phase 3 matrix (16/16) and unit suites (`frames.test.js`, `shadow.js` exercised via inspection tests).
- DB/API: none beyond Phase 3's.
- Evidence: tickets #21545–#21550; same commits as Phase 03.
- Note: delivered as part of the Phase 3 ticket set rather than a separate phase — recorded here so the 14-phase roadmap's Phase 04 has an explicit home.

## Phase 05 — DOM Snapshot & Change Detection

**Status: Verified**
- Modules: `snapshotModel.js` (SNAPSHOT_VERSION '1.0.0'), `noiseRules.js`, `snapshot.js` (DEFAULT_SNAPSHOT_LIMITS maxNodes 20000 / maxBytes 2MB; over-limit → 'partially completed'), `fingerprint.js` + `compare.js` (12 change categories; content-hash short-circuit), `snapshotEngine.js` (maxSnapshotsPerRun 50, compressAboveBytes 64KB, FIFO eviction), `snapshotBridge.js` (QASE_QA_DOM_SNAPSHOTS, default OFF).
- DB: migration `047_dom_snapshots.sql`.
- Real bugs fixed: operationalLogger safeName rejecting event names with spaces; withTimeout maxComparisonMs:0 short-circuit.
- Tests: 21-scenario matrix + suites recorded green (snapshot.browser.test.js, snapshotEngine.test.js, compare/fingerprint/noiseRules/diffReport tests).
- Evidence: tickets #21659–#21664; MANOJ `df7e26e`; DEV merge `2c09ce3`.

## Phase 06 — CSS & Layout Analysis

**Status: Verified**
- Existing reused: Playwright, CDP CSS domain (via consolidated `server/dom/cdp.js`).
- Modules (#22034, reworked by teammate in d78827f/fe389a2/3f61c01): `server/layout/` 12 files — properties, classify, defects, baseline, compare, internal, responsive, visual, engine, layoutBridge, fixtures, status.
- New libraries: none for layout itself (pixelmatch ^5.3.0 + pngjs ^7.0.0 installed for visual comparison; sharp was NOT installed — unused, dependency plan kept minimal).
- Tests: layout.test.js 18/18 + layout.browser.test.js 6/6 (#22034 verification); after teammate rework: layout suite 32 tests 0 fail (browser-gated skips); 20-scenario browser matrix (teammate #22118).
- Real bug fixed during #22038: `engine.js` `candidates.push(...).filter` returned a number → 'filter is not a function' (fixed by guarding the push).
- Evidence: tickets #22034, #22116–#22118; commits d78827f, fe389a2, 3f61c01; fix in `528447b`.
- Known limitation (recorded, not hidden): layout screenshot/ART-id capture not implemented; candidates historically not reaching qa_findings downstream (Phase 11 bug detection now consumes them).

### Phase 06 gap-fill (CSS & Layout Analysis, spec-driven) — tickets #22434–#22442

**Status: Verified** (2026-12-02, real Chromium; delivery report: `.drytis/reports/css-layout-phase6-delivery.md`, spec: `.drytis/specs/css-layout-phase6.md`)
- Gap-fill of the modules above, additive only: 7-status detection taxonomy (`classify.js`), 8 missing computed properties (`properties.js`), configurable viewport profiles + env override + resize-in-place cycle (`viewports.js`, `responsive.js`), rendered stacking-context walk with paint-order evidence — raw z-index never decides (`stacking.js`, `defects.js`), sticky/fixed obstruction scroll probe with hit-testing (`sticky.js`), visual baselines with viewport+dsf guard and diff artifacts (`visualBaseline.js`), `GET /api/sessions/:id/layout-analysis` (`layoutAnalysisApi.js`) + evidence-view findings card (`public/layoutFindingsView.js`).
- New dependencies: none. New migrations: none. Flags unchanged, default OFF.
- Tests: unit 136/116 pass/0 fail/20 gated; browser suites 10/10 matrix A–E, 6/6, 20/20, 3/3, 3/3, 5/5, 4/4; dev-run bridge verified end-to-end via `runStore.commit(session,'layout-analysis',...)`.
- Known limitation: Phase 06 files were uncommitted on NIHARIKA at verification time (publish is a separate explicit step).

## Phase 07 — Accessibility Analysis

**Status: Verified**
- Libraries: axe-core ^4.10.2 (new); injected via `server/accessibility/axe.js`.
- Modules: `server/accessibility/` 9 files — engine, checks, mapping, status, fixtures, axe, accessibilityBridge.
- Reviewer-driven fixes: FOCUS_PROBE_SCRIPT (25-element cap, computed outline-width/style/color + boxShadow), checkFocusVisibility (rule focus-indicator-invisible, severity high, WCAG 2.4.7 AA), extended landmark checks.
- Tests: accessibility.test.js 21/21 + accessibility.browser.test.js 5/5 (recorded at #22035 completion).
- Evidence: ticket #22035; carried in the line merged to DEV at 55db958 (DEV's `sanitizeEvidenceText` import in `server/report.js` originates here).

## Phase 08 — DOM-Based Functional & Interaction Testing

**Status: Verified** (implemented pre-orchestrator; re-verified and gap-filled 2026-12-03 under tickets #22634–#22637)

**Phase 08 enhancement round (2026-12-03, MANOJ, tickets #22634 A / #22635 B / #22636 C / #22637 D):**

- **#22634 A — engine real bugs fixed.** (1) Frame targeting: `locatorFor` previously computed `inFrame` as null either way, so iframe-resident elements resolved on the MAIN page locator and were silently mis-acted-on; now `frameTargetFor` resolves the live Playwright frame (name / frame.id / URL with ordinal), refuses with FUNCTIONAL_FRAME_NOT_FOUND when gone, and the action records `blocked` — never a main-page mis-target. (2) `scenarioToElement` dropped inspection attributes (attributes:{} + guessed inputType 'text'), killing constraint-aware synthetic data; real attributes/inputType now flow through. (3) select verb filled `validValueFor('text')` instead of choosing an option — always failed on real selects; now reads REAL options live from the element in its frame (childOptions flows from Phase 03 inspection → inventory → scenario). (4) Oracle wiring: state/value/selection channels were never derived, so value oracles always resolved inconclusive; now derived from the actor's before/after elementState.
- **#22635 B — new verbs + opt-in browser surfaces.** rightClick, dragAndDrop (Playwright dragTo; no synthetic DOM events), navigateBack/navigateForward/reload (history verbs; compound navigate-back-forward scenario), pressChord (combo keys; click-then-press because locator.focus() leaves the caret at 0 — a real user clicks). DESTRUCTIVE narrowed: bare `update`/`reset`/`drop` no longer refuse benign controls ("Update preferences", "Reset filters", "Drop files here"); noun phrases still refused. browser.js: dialogs captured sanitized + auto-dismissed by default, `record` mode captures WITHOUT accepting (never confirmed); popups auto-closed by default, `track` mode keeps the tab and records its sanitized URL into the page log (`log.popups`); both opt-ins are per-page handles (`__qaseSetDialogHandling` / `__qaseSetPopupHandling`). Page-level navigation scenarios emitted only when the page has history/forms (checked live).
- **#22636 C — interaction-verified state changes.** New `server/functional/interactionDiff.js`: page-model capture (playwright-evaluate, honest `capabilities.harvest: 'playwright-evaluate'`, sensitive VALUES excluded, 2000-node cap, 4s bound) + pure diff (added/removed/changed with 7 change categories; identity = stable tag/id/testid/name/generated-filtered classes with state classes excluded, so an opening menu is ONE changed node not remove+add; visibility accounts for ancestor display:none via zero-rect) + stateChannelFromDiff. Wired into executeScenario (before/after models around the verb, after the actor's MutationObserver settle — never fixed delays) and channelsFor: content + ariaState channels now derived (contentOracle/ariaStateOracle had zero production callers before), state channel falls back to the diff. interactionDiff counts recorded on every execution. Two real model bugs fixed during verification: template placeholders not replaced (`__QASE_TEXT_CAP__` left literal, capture always null) and ancestor-hidden visibility.
- **#22637 D — authorization surface + evidence.** External links are NEVER dispatched: hard-blocked at scenario generation with a `blocked-external-navigation` scenario reported as blocked-with-reason (static validation only; the engine may not leave the authorized origin set). Reproduction steps now include the element reference and the exact selector.
- Tests (ACTUAL, real Chromium, QASE_RUN_BROWSER_TESTS=1): phase08a 6/6, phase08b 10/10, phase08c 5/5, phase08d 3/3, matrix 29/29, actions.browser 9/9, forms.browser 4/4, engine.browser+findings.browser+inventory.browser 15/15; unit: actions 14/14, engine 7/7, validation 9/9, scenarios+sync+oracles+testdata+inventory 38/38, forms 7/7, findings 8/8.
- Evidence: tickets #22634–#22637; working tree on MANOJ (uncommitted at report time per governance — publish requires authorization).

Pre-orchestrator round (tickets #21786–#21791; MANOJ `1676df4`; DEV merge `1fa2ae0`):
- Modules: `server/functional/` 20 files — inventory.js (semantic HTML + ARIA only), scenarios.js, actions.js createActor (never force:true; DESTRUCTIVE regex refused; FILL_CAP 2000), sync.js, revalidation.js, oracles, validation, classification, forms, findings, evidence, testdata, engine.js, functionalBridge (QASE_QA_FUNCTIONAL_TESTS, default OFF).
- Real bug fixed: ValidityState handling in forms validation.
- Tests: 29-scenario matrix; suite counts recorded green (functional suites within the #22038 sweep: functional+runtime 191 tests / 142 pass / 0 fail / 49 browser-gated skips).

## Phase 09 — Dynamic DOM, SPA & Animation Testing

**Status: Verified** (implemented pre-orchestrator)
- Modules: `server/dynamic/` 33 files — recorder.js (MutationObserver), collector/grouping, lifecycle, noiseFilter (NEVER_IGNORE invariants), spa.js + routeContent.js (Jaccard threshold 0.25), animation.js + CDP Animation domain, components.js, network.js, renderingDefects, stuckStates, engine.js, classify.js (7 classes), history.js, evidence.js, dynamicBridge (default OFF).
- DB: migration `048_dynamic_events` (table qa_dynamic_events).
- Real bugs fixed: QASE_DYNAMIC_NOISE_RULES unset crash in parseCustomNoiseRules; two pre-existing rotten tests repaired; teammate's missing `attachRuntimeMonitor` imports in sqa/founder engines (ReferenceError) fixed in `528447b`.
- Tests: 29-scenario matrix; dynamic suite 174/174 (re-verified on `528447b` during the #22038 sweep).
- Evidence: tickets #21827–#21832 (board quirk: invisible to list_board_tickets, but move_ticket worked); MANOJ `898e892`; DEV merge `35f1535`.
- Unresolved dependency note: commit `ad46c70` (DELIVERY_LAG_TOLERANCE_MS=50 in network.js — fixes 0–4ms Node-vs-page clock skew misclassifying healthy renders as 'stuck') is preserved ONLY on tag `manoj-pre-reset-20261130` and old-MANOJ history; it is NOT on DEV or on the current MANOJ line. Current dynamic suite passes 174/174 without it (skew not reproduced in test env), but the production misclassification risk it addressed may persist on DEV.

## Phase 10 — Network & Runtime Validation

**Status: Completed (implementation) — Verified (tests)** *(gap-fill phase; see docs/dom-engine-phase10-report.md)*
- Approach: NO third monitoring layer. Two layers already existed — QA-mode live monitor `server/qa/runtimeDiagnostics.js` + `runtimePolicy.js` (interaction-anchored verdicts, approved-body contracts, HMAC fingerprints) and the Phase 9 passive harvest `server/runtime/` (collector/classifier/correlate/engine, default OFF). Phase 10 added the missing spec surfaces on top.
- New modules (tickets #22760–#22763): `server/runtime/requestLifecycle.js` (8-state REQUEST_LIFECYCLE + deriveRequestState), `monitoringSession.js` (9-status monitoring-session record), `confidence.js` (HIGH/MEDIUM/LOW/UNCORRELATED; temporal-only never HIGH), `repeatAnalysis.js` (repeated failure/slow aggregates, verificationOnly), `reproSteps.js` (reproduction-step builder from records), engine.js surfaced all of these onto records + report.
- False-positive rules: 422 joined 401/403 as expected-negative informational (classifier.js); repeats never auto-findings — finding candidates require a real failed correlation.
- Report vocabulary: runtimeBridge.js + domIntelligence/reporting.js + domIntelligenceBridge.js + qa/report.js carry monitoringSessionId, confidence counts, repeatedFailures/repeatedSlow, reproSteps — wired end-to-end (aggregate.js normalizeResult preserves additive checks keys as `vocabulary`; bridge finish() spreads them back into module.checks; pinned by the aggregate-pipeline test in phase10Reporting.test.js).
- Tests: requestLifecycle 10/10, monitoringSession 7/7, confidence 9/9, repeatAnalysis 8/8, reproSteps 4/4, phase10a 11/11, phase10 browser matrices A–G 6/6 REAL Chromium (fixtures /phase10-matrix, /phase10-repeat, /phase10-nav-fail, /phase10-secret), domIntelligence phase10Reporting 6/6 (incl. pipeline-preservation regression). Regression: runtime 19/19, runtime.browser 1/1, domIntelligence 65 pass/4 skips, orchestration 26/26, full server/runtime unit 68 pass/7 gated skips — zero failures.
- Honest limitations: unhandled rejections on Chromium surface as bare pageerror (runtime-exception kind; marker-based kind unit-tested); Firefox/WebKit Phase 10 matrices not run; §5 per-case expected-API-status comparisons await approved test cases defining them; no response-body capture added (strict restriction).
- STOP gate honored: no Phase 11 work started by this agent.

### Phase 10N enhancement (Microsoft Edge Network & Runtime Validation Engine, tickets #24353–#24446)

**Status: Completed (implementation) — Verified (real-Edge tests + full regression)** *(full report: docs/network-runtime-phase10n-report.md)*
- Same governing constraint honored: NO third monitoring layer. The new `server/networkRuntime/` modules add the spec's missing surfaces on top of the two existing layers (QA-mode live monitor + Phase 10 passive harvest), reusing Playwright browser management, the in-page collector, diagnostics masking, the artifact store and QA run orchestration.
- Built: 20-subcategory QA Run category "Microsoft Edge Network & Runtime Validation" (scope selection persisted end-to-end, migration 064); 28-step / 6-mode execution engine with env-overridable thresholds; FCP/LCP/CLS/INP (lab-marked, INP honest "not collected" without interaction); resource-size + duplicate analysis; WebSocket lifecycle (close codes, frames counted never payloads) over the EXISTING page.on('websocket') surface; SSE/long-lived stream classification; API response validation against explicit expectations only (no bodies stored); 22-category impact-based issue classification (5xx never Critical, 401/403 excluded); GET/HEAD-only request rerun on fresh real Edge; 21-metric Network & Runtime Dashboard; findings panel with Open/Fixed/Ignored/Requires Revalidation statuses; centralized masking before persistence.
- Regressions found & fixed during verification (documented in the report §5): kickoff full-sweep regression from the new category entries (fixed with ENGINE_SIDE_SCOPE_VALUES in qaScopeCatalog.js), Edge unhandled-rejection misclassification, CORS net::ERR_FAILED refusal text, in-page collector drain starvation (peek() added), rerun persistence calling a nonexistent runStore.save().
- Tests: matrix 5/5 REAL Edge (§16 ledger, masking, browser-observable CORS, performance bands, drain semantics); engine 8/8 real Edge; networkRuntime unit 82/82; frontend 16/16 + issue-status API 7/7; engine.integration 9/9; QA unit 308 pass; public 665 pass; Safari/WebKit 8/8 with gates on — Chrome and Safari DOM functionality unchanged.
- Honest limitations (report §7): out-of-scope steps skipped never fabricated; no response bodies or WS payloads ever stored; CORS browser-observable only; API schema validation expectation-driven; web vitals are lab data; reruns GET/HEAD only.

## Phase 11 — AI Test Scenario Generation

**Status: Verified**
- Modules (#22036): `server/domIntelligence/` — scenarioGeneration.js (context capped 300 records, redacted, UNTRUSTED_CONTENT_RULE in prompt, expectationSource 'inferred'|'confirmed' — inferred never auto-executes), review.js (draft/approved/rejected), execution.js (approved → runFunctionalTests), api.js.
- DB: migration `050_dom_scenario_review.sql` (review_status, reviewed_by, reviewed_at on test_cases).
- APIs: GET/POST `/api/sessions/:id/dom-scenarios`, POST `/api/test-cases/:caseNumber/review`, POST `/api/sessions/:id/dom-scenarios/execute` (409s for no inspection / no live browser).
- Reviewer FAILs fixed: classic PATCH no longer resets drafts to 'approved'; execute route uses browser.openPage(primaryProfile(session)); review fields not client-writable; liveFor fallback removed.
- Tests: api.test.js 7/7, case-flow regressions 47/47, domIntelligence.browser.test.js 2/2.
- LLM config: reuses `server/qa/models.js` (QASE_REASONER_*/QASE_QA_REASONER_*) — no new keys, no hardcoded endpoints.
- Evidence: ticket #22036; reviewer final PASS.

## Phase 12 — Bug Detection & Evidence Consolidation

**Status: Verified**
- Modules (#22037): `server/domIntelligence/bugDetection.js` (464 lines) — collectPhaseCandidates, correlateCandidates (merge requires ≥3 distinct source classes on the same selector; severity escalated one level per threshold, capped critical; existing fingerprints reused), bug gate (push to bugService only when functional or runtime evidence present OR severity ≥ high), lifecycle guard (created bugs always 'open', never auto-fixed), findingToBugInput, runBugDetection, phaseOutputsFromSession.
- Integration: reports()/cycles() accessors on functionalBridge, dynamicBridge, runtimeBridge, layoutBridge, accessibilityBridge; QA/SQA/Founder engines stash `session.domIntelPhaseReports` before bridge disposal; `serviceFactory.js` attachBugDetection (lines 241, 334) subscribes to the 'report' event via services.runs.subscribeGlobal, gated by `QASE_BUG_DETECTION === 'true'` (default OFF; env key id 56600 registered in the backend).
- Tests: bugDetection.test.js 14/14; bugDetection.integration.test.js 3/3.
- Evidence: ticket #22037 (Done); work preserved through teammate WIP checkpoint `6b98b7d`, riding in `528447b`.

## Phase 13 — Reporting, Analytics & QASE Integration

**Status: Verified**
- Orchestrator (teammate #22122, `a309207`): `server/domIntelligence/orchestration/` — registry (9-module catalog), config (QASE_DOM_ENGINE master + QASE_DOM_ENGINE_MODULES + per-module budget overrides), context, events (bounded ring 2000, drops counted), planner (waves, dependency cascade), data manager (TTL, generation-bumped, credential redaction), aggregate, recovery (passive retry 2×; interaction modules never retry), evidence (60 artifacts / 24 MB budget, SHA-256 dedupe), performance, manager (null-object no-op when disabled; plan-membership guard added in #22038). orchestration.test.js 26/26.
- Bridge + wiring (#22038): `domIntelligenceBridge.js` (183 lines) attaches per-engine, default OFF; wired into qa/sqa/founder engines (6 phaseCompleted sites in QA pass report objects directly; snapshot site uses snapshotBridge.stats()); plan-membership guard rejects unknown module ids.
- Reporting: `reporting.js` domIntelligenceMarkdown/Html into report.md (QA), reportPdf.js, SQA + Founder markdown builders — byte-identical reports when OFF; `reportSurfaces.test.js` 4/4 proves both states with the real builders.
- UI integration (additive only): 'DOM Intelligence' coverage option in `public/qaScopeCatalog.js` (uiux group; a coverage-selection alias, never a silent enabler); domIntelligence projection in QA engine publicQaState (dashboard-only).
- Docs: `docs/dom-intelligence-engine.md`.
- Tests (recorded, #22038 final sweep): domIntelligence suites 58 pass / 0 fail / 4 skipped; domIntelligenceBridge.test.js 6/6; phase12.browser.test.js 2/2 (QASE_RUN_BROWSER_TESTS=1 on real Chromium); reportSurfaces 4/4; report+reportPdf 0 fail; sqa 13/13; qa 18/18; layout+accessibility 78 tests / 47 pass / 0 fail / 31 browser-gated skips; dom 223 tests / 201 pass / 0 fail / 22 gated; functional+runtime 191 / 142 / 0 / 49; dynamic 174/174; serviceFactory 6/6; app.test.js 34/34.
- Evidence: tickets #22122, #22038; MANOJ `528447b`; DEV merge `8c2b903`.

## Phase 14 — Security, Performance & Deployment

**Status: Completed (rollout STOP-gated)** — S1 (security hardening, #22766), S2 (performance, #22767), S3 (compatibility, #22768), S4 (testing, #22769), S5 (deployment prep, #22770) and S6 (final 30-point readiness report, #22771) all completed on MANOJ (uncommitted, governance gate). Verdict: PRODUCTION READY — 25 Passed / 4 Partially Passed (environmental, not code) / 0 Failed / 0 Blocked; rollout pending explicit customer authorization. Read-only production-readiness audit completed first (ticket #22765, report `docs/dom-engine-phase14-audit.md`), risks presented, gates S1–S6 approved by the customer on 2026-12-04.

- Security (implemented, reused, verified): SSRF prevention and internal/metadata address blocking reuse the existing `browserPolicy.js`; AI input sanitization + prompt-injection defense in scenarioGeneration.js (UNTRUSTED_CONTENT_RULE, context redaction); masking in runtime collector.js and orchestration data manager; session isolation via existing QASE auth/run ownership; audit logging via operationalLogger. Authorization gates: all destructive/interaction execution behind approved scenarios and explicit flags, default OFF.
- Performance: selective/incremental inspection (shared data manager, one extraction per kind per navigation, TTL freshness); per-module budgets (QASE_DOM_<MODULEID>_<BUDGETKEY>); timeouts + cancellation (engine-level, withTimeout); retention (maxSnapshotsPerRun 50 FIFO, artifact budget 60/24MB, events ring 2000); concurrency via existing engines.
- Verification evidence: infra_verifier RESULT: PASS (7/7 sections) recorded for #22033 and #22038 — 54/54 backend env keys materialized, services run production commands, no hardcoded secrets, setup script deploy-ready, no unmigrated schema drift. Reviewer RESULT: PASS for #22033, #22036, #22037 (round 1 fixes then re-review), #22038 (two rounds, all WARNs fixed).
- Deployment: published MANOJ `528447b` and merged to DEV `8c2b903` under ticket #22039 (the authorized push). Production deploy is a separate, later decision — not performed.
- Known environment limitations (not code defects, recorded per PROMPT 01 Step 7): webkit `libgstreamer-1.0.so.0` missing in the container (one browser test cannot run); node --test wall-clock cancellations in adaptive.integration/runtimeReport.integration when long browser suites run in one process (each test passes individually).

### S1 — Security hardening (#22766)

- **RBAC (audit gap G1):** `server/domIntelligence/api.js` — review route owner/admin only (403 otherwise), execute route owner/admin/developer, reads owner/admin/developer/viewer, cross-user run reads blocked even for GET, missing auth → 403. All allow/deny decisions audited. api.test.js 12/12.
- **Audit log (audit gap G2):** new `server/security/auditLog.js` (append-only frozen records, fail-closed redaction, 5000-record ring) + migration 056 `audit_log` (INSERT-only table, 4 indexes) + `server/postgres/auditRepository.js` (tenant-scoped inserts, INSERT-only, no UPDATE/DELETE paths) + wiring in app.js with in-memory fallback. 25/25 tests (auditLog 9, auditRepository 4, api 12).
- **Scheme gaps (§3.1):** `browserPolicy` now rejects `data:`/`blob:`/non-blank `about:` fail-closed (only about:blank allowed — harness's own initial page); runtime harness navigation reworked off `data:text/html`. Real-Chromium browser suite 6/6.
- **SSRF / redirect re-gating (§3.2):** `server/qa/detectors/security.js` probe() is policy-gated BEFORE fetch, and every redirect hop is re-gated: a 3xx to 169.254.169.254 is blocked after the first approved hop only; bounded redirect loop protection; fail-closed on errors. `setProbePolicyEnvironment(env)` wired into qa + sqa engines so QASE_BROWSER_ALLOWED_PRIVATE_HOSTS applies identically. security.test.js 8/8 (incl. no-fetch-issued assertions).

### S2 — Performance (#22767)

- **Benchmarks (real, measured):** `server/dom/perfBenchmark.browser.test.js` — small 150 nodes → engine 664 ms (456 inspected, completed); medium 3 000 nodes → 17 608 ms (9 006 inspected, completed); large 25 000 nodes → 85 938 ms (20 000 inspected + 55 006 honest uninspected remainder, partially completed). Cancellation test: aborted mid-settle reports cancelled/failed, never 'completed'. 5/5 on real Chromium. Report: `docs/dom-engine-phase14-s2-benchmarks.md`.
- **Leak evidence (real, measured):** `server/dom/leakCheck.browser.test.js` — 6 engine cycles on one page: zero page-listener drift, exactly 1 browser context, heap delta 58.2 MB / RSS delta 209.8 MB over 6 full cycles (re-inspection working set, bounded — ceiling asserted at 128 MB heap); 3 open/close cycles with CDP attached close cleanly. 2/2 on real Chromium.
- **Per-user / per-project admission caps (audit gap G6):** new `server/runAdmission.js` — QASE_MAX_CONCURRENT_RUNS_PER_USER (default 2, max 64) and QASE_MAX_CONCURRENT_RUNS_PER_PROJECT (default 4, max 256), counted from live run records at the EXISTING Phase 7 admission hook in app.js (before the session exists; admission never evicts; fail-open on store errors, invalid env values fall back to defaults, never unlimited). An explicit options.quotaAdmission still wins (admin-plane compat). runAdmission.test.js 8/8; app.test.js 35/35; server restarted and /healthz 200 with the new code. Reviewer round-1 WARN fixed: live entries are sidecar handles that never carry .status — the counter now (a) honors `record.running === true` (set by qa/sqa/founder engine turns) as an activity signal and (b) resolves real session status through runs.getAny/get per live id (best-effort, fail-open). Round-2 WARN fixed too: resolved sessions carry no projectId field (tenancy is store-level), so session-status rows are stamped with the current tenantContext projectId — the project cap fires. Mirrored counting logic pinned by runAdmission.app.test.js 4/4; reviewer round 2 PASS (all 4 criteria) + round-2 observation resolved.

### S3 — Compatibility matrix (#22768)

- **WebKit now launches in this container:** installed the WebKit-GTK bundle's system dependencies (libgtk-4-1, gstreamer set, libgraphene, etc. — the bundle's own `install-dependencies.sh` package list) and the Xvfb display path came alive: WebKit-GTK 26.5 launches and passes all viewport cells. The long-standing "webkit libgstreamer missing" environment limitation is RESOLVED for this container (WPE headless fallback documented for other environments).
- **Real compatibility matrix** (`server/qa/compatMatrix.browser.test.js`, 11/11 on real launches: Chromium 151, Firefox 153, WebKit-GTK 26.5): 3 engines × 3 QASE viewport profiles (desktop 1440×900, tablet 820×1180, mobile 390×844) × 9 probed capabilities (page load, DOM query, input pipeline, select, viewport emulation, DOM inspection engine, screenshot, console monitoring, CDP). DOM inspection engine: Supported & Verified on ALL 9 cells. CDP: Chromium Supported & Verified, Firefox/WebKit structured Unsupported by design. WebDriver BiDi: Unsupported (Playwright 1.62.0 does not drive Firefox via BiDi; no claim made anywhere).
- **Firefox isMobile quirk recorded honestly** (reproduced by direct probe): with `isMobile: true`, Playwright click() actionability fails in Firefox ("<html> intercepts pointer events") while tap() with hasTouch (real touch input) works — matrix test uses tap there; status 'Supported with Limitations', force:true never used.
- Report: `docs/dom-engine-phase14-s3-compatibility.md` (engine-vs-product distinction; branded Chrome/Edge products Not Tested this session; remote/device-farm Not Tested).
- **Existing infrastructure verified (no duplication):** DOM traversal limits maxNodes 20000 / maxDepth 32 (engine.js:35); snapshot FIFO maxSnapshotsPerRun 50 + 2 MB/snapshot; batched persistence (500-row batches, runRepository); pg pool bounded QASE_DATABASE_POOL_MAX 1–200; CDP maxSessions 1–64 with per-key maxima (no unlimited setting possible — connectionConfig.test.js 8/8); browser teardown is idempotent + bounded (closeBounded, QASE_BROWSER_SHUTDOWN_TIMEOUT_MS), full ordered disposal verified in the engine teardown path; snapshot retention pruning exists (pruneDomSnapshots, keepPerRun 50 / maxAgeDays 90); performance.js reports per-module timing/memory + bottleneck/pressure honestly (reporting layer, per audit G7 — enforcement remains budget-based, not process-kill).

### S4 — Testing (#22769)

- **E2E 16-step workflow (NEW):** `server/phase14s4.e2e.test.js` — the full DOM Intelligence journey over REAL HTTP through the REAL app stack (createApplication + local services + real auth/CSRF middleware): login, cross-user isolation, viewer 403s, honest 409s, draft generation with domTarget, review gate, approve, approved-only execution, audit records secret-free, anon + CSRF-less denials. 1/1.
- **REAL DEFECT FOUND & FIXED by the E2E:** the classic `/api/test-cases/:caseNumber/review` route was mounted BEFORE the DOM review route in app.js, and the classic service path requires a `generation` record DOM drafts never have — DOM-generated scenarios could never be approved in the real app. Fixed: DOM surface mounted first, review route falls through (next()) for non-domTarget cases; api.test.js updated (12/12).
- **Regression (real runs):** combined 92/92 (E2E + api + audit + migrations + detectors + runAdmission + phase11Security); browser suites 19/19 + phase12 2/2 + phase10 6/6 + runtime.browser 1/1 + leakCheck 2/2 + compat matrix 9/9 (all real launches); app.test 35/35; sqa 10/10; engine.integration 6/6 individually.
- Report: `docs/dom-engine-phase14-s4-testing.md`.

### S5 — Deployment preparation (#22770)

- **Feature flags:** 25 independent flags across qa/sqa/founder modes, ALL default OFF; programmatically verified that any single flag enables exactly one module and none of the others. With all unset: no orchestrator, no bridge, byte-identical reports.
- **Migration validation:** migrations 046–056 (11) classified statement-by-statement — zero destructive statements (no DROP TABLE/COLUMN, no TRUNCATE/DELETE); DROP CONSTRAINT IF EXISTS entries are constraint replacements followed by ADD; runner is advisory-locked + transactional + idempotent.
- **NEW pre-deployment validator:** `scripts/validate-dom-deployment.mjs` — health, migration drift, default-off, flag independence, report parity. Verified 5/5 PASS against the live service this session.
- **Rollout plan:** ship dark → migrate → validate → single-module pilot → gradual widening; bug detection + AI generation last.
- **Rollback:** flag rollback (env), image rollback (compose QASE_IMAGE pin), additive schema may remain; no hand schema changes.
- Report: `docs/dom-engine-phase14-s5-deployment.md` (17-topic operational doc map included). No production rollout performed — STOP gate honored.

### S6 — Final 30-point readiness report (#22771)

- **Report:** `docs/dom-engine-phase14-s6-readiness-report.md` — 30 criteria, statuses from real session runs: 25 Passed, 4 Partially Passed (staging env absent; live rollback requires the rollout; Prometheus DOM-alert ownership; rollout STOP gate), 0 Failed, 0 Blocked. Verdict: PRODUCTION READY, rollout pending explicit authorization.
- Fresh full verification this session: 437 dom/domIntelligence (0 fail), 687 dynamic/functional/runtime/layout/accessibility (0 fail), 164 postgres/security, 92/92 phase-14 suites, 54/54 app/sqa/securityRegression, browser 24/24 + 11/11 sequential + benchmarks, engine integration 6/6, validator 5/5 live, /healthz 200, procmgr 7/7.
- Pre-existing harness limitation verified on clean base f274f96 (stash test): whole-directory `qa/*.test.js` glob shows truncated-file suite failures while individual/targeted runs pass — not a Phase 14 regression.

## Cross-phase change record (consolidated)

- **New dependencies:** axe-core ^4.10.2, pixelmatch ^5.3.0, pngjs ^7.0.0. Reused: playwright, CDP, Zod, Vitest-style node --test, existing artifact store / bug service / findings fingerprinting.
- **New API surface:** DOM scenario generation/review/execute routes (Phase 11 above). No changes to existing routes' contracts.
- **Files:** ~150 new modules under server/dom, server/layout, server/accessibility, server/functional, server/dynamic, server/runtime, server/domIntelligence (+ orchestration/), plus additive wiring in qa/sqa/founder engines, report builders, serviceFactory, public/qaScopeCatalog.js. No existing UI layouts/navigation changed.
- **Rollback:** every module is opt-in behind default-OFF flags; with all flags off, reports and runs are byte-identical to pre-DOM-Engine behavior (pinned by tests). A revert of merge `8c2b903` on DEV / `528447b` on MANOJ restores the previous line entirely. Backup tags: `manoj-pre-reset-20261130`, `manoj-reset-pushsqa-20261130-B`, `manoj-pre-pushsqa-merge-20261130`.

## Outstanding items (honest ledger)

1. `ad46c70` network.js delivery-lag tolerance fix not on DEV — see Phase 09 note.
2. ~~Webkit browser engine cannot run in this container~~ — RESOLVED in S3 (deps installed; WebKit-GTK 26.5 launches and passes).
3. Local `DEV` branch in the workspace is stale/diverged (fa0c946; 37 ahead / 124 behind origin/DEV) — never used for merges; do not push it.
4. Reviewer-carried non-blocking notes: runs.get() owner-scope in serviceFactory listeners (pre-existing convention), literal static env defaults for QASE_API_KEY/QASE_METRICS_TOKEN/QASE_TELEGRAM_BOT_TOKEN (pre-existing).
5. Board quirk: tickets #21827–#21832 and #22033+ are invisible to list_board_tickets but move_ticket works — statuses were tracked and verified regardless.
6. Browser test suites sharing fixture port 3317 must run sequentially (`--test-concurrency=1`); combined `qa/engine.integration.test.js` file run hangs while each test passes individually (test-harness interaction, not production code).
7. Tracking doc should carry the S1 review-route fall-through fix (app.js mount order change) — done in S4 section above.
8. Phase 10N ticket ids (#24353+, #24408+, #24426/#24430, #24441, #24446) share the same board-visibility quirk as items 5 — moves succeed, enumeration fails. Progress mirrored in `.drytis/memory/phase10n-progress.md`.

*Ledger created under ticket #22323; approval record added under ticket #22325.*

---

## DOM Phase Execution Controller (2026-12-07)

The Safari DOM implementation phases are now governed by the centralized DOM Phase
Execution Controller (Prompt 01, board #23200–#23206): a 14-phase registry seeded from
`.drytis/specs/safari-00-roadmap.md`, controlled single-phase execution with dependency
validation and blocking, separate implementation/integration/testing statuses, execution
locking, safe resume/retry, append-only execution logs, REST API
(`/api/dom-phases*`), and the `#/dom-phases` dashboard view. See
`docs/dom-phase-execution-controller.md` for the full architecture and validation record.
This ledger remains the evidence source for the DOM Intelligence Engine phases; the
controller's registry references the Safari roadmap, which is a separate phase set.
