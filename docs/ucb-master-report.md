# QASE Universal Cross-Browser DOM Intelligence & Complete QA Automation — Master Architecture Audit

**Scope:** MASTER PROMPT implementation on the MANOJ branch — one unified DOM
intelligence & QA automation engine for Chrome, Edge, Firefox and Safari with
browser-specific adapters and a unified capability registry, across the 24
implementation phases.

**Audit date:** 2026-12-12 · **Base:** MANOJ @ 0a64847d · **Auditor:** leader +
researcher sub-agent (read-only recon) · **Method:** direct code inspection of
every candidate layer, module counts, live phase-state files, registry
inventories, engine wiring paths, and full regression history in
docs/dom-engine-tracking.md.

This is the Phase-01 audit the master prompt requires: **what already exists,
what is a genuine gap, and what UCB will build** — before any code changes.

---

## 1. The engine as it stands

One Node.js application (server + public) with a QA automation engine
(`server/qa/`) that drives real browsers via Playwright, a DOM-intelligence
layer (~150 modules under `server/dom`, `server/layout`,
`server/accessibility`, `server/functional`, `server/dynamic`,
`server/runtime`, `server/networkRuntime`, `server/domIntelligence/` + its
orchestration registry) and browser-specific adapters under `server/safari/`
(150 files, W3C WebDriver) and `server/edge/` (38 files) and
`server/edgeDyn/` (Edge dynamic DOM suite).

The 14-phase DOM engine ledger (docs/dom-engine-tracking.md) shows all 14
phases **Verified**, with real test evidence, ending "PRODUCTION READY
pending customer rollout authorization". The prior final-audit spec
("prompt-d") exists but its final report was never written.

**This audit confirms: much of the master prompt is already built.** The
plan therefore builds only the genuine gaps, preserving every working module.

## 2. Browser support matrix (current, verified)

| Browser | Launch path | Status | Notes |
|---|---|---|---|
| Chrome / Chromium | Playwright chromium (qa/browser.js) | **Supported** | Default engine; full 14-phase DOM intelligence, networkRuntime |
| Microsoft Edge | Playwright chromium with branded binary at /workspace/.local-browsers/edge (Edge 142.0.3595.94) | **Supported as branded Chromium** | QA runs must request engine `chromium` (POST /api/sessions rejects `edge` with 400); Phase 10N network/runtime validation runs on real Edge sessions |
| Firefox | Playwright firefox | **Supported** | DOM intelligence + QA engine |
| Safari | Playwright webkit | **Supported as engine-equivalent** | WebKit, honestly labeled engine-equivalent by browserSupportResolution |
| Safari (real, native SafariDriver) | server/safari/ W3C WebDriver adapter (~100 files) | **Built, registered, never driven by the QA engine** | Requires remote macOS endpoint (QASE_SAFARI_WEBDRIVER_URL); qa/engine.js always uses Playwright WebKit for engine 'safari' |

## 3. Phase-by-phase status (24 master-prompt phases)

| Phase | Prompt requirement | Status | Where / Gap |
|---|---|---|---|
| 00 | Governance: docs, support matrix, dependency registry, phase controller, risk register | **Partial** | dom-engine-tracking.md, .qase/domPhaseState.json, edgePhaseCatalog (14 Edge phases all Not Started — governance surface only). No unified ledger for this scope → UCB-01 |
| 01 | Full architecture audit before modifying anything | **Done (this document)** | — |
| 02 | Universal browser connection engine | **Partial** | 3 solid launch paths (qa/browser.js, server/edge/, server/safari/) but no unified adapter contract; 'edge' not a legal engine id; real Safari never drives the QA engine → UCB-04 |
| 03 | Universal DOM inspection (interactive elements, attributes, selectors, XPath, visibility, enabled, bounding rects, DOM hierarchy, chunking, no sensitive logs) | **Done** | DOM engine phase 03 (Chromium/Edge) + Safari SafariDriver inspection services; chunking for large DOMs exists |
| 04 | Shadow DOM / iframes / SPA navigation | **Done** | DOM engine phase 04 |
| 05 | DOM snapshots & change detection (MutationObserver, before/after evidence) | **Done** | DOM engine phase 05 |
| 06 | CSS/layout (overlap, alignment, clipping, overflow, z-index, flexbox/grid, responsive, multi-viewport, browser-specific differences) | **Done** | DOM engine phase 06 (multi-viewport; browser-diff framework) |
| 07 | Accessibility (axe-core, WCAG mapping, severity) | **Done** | DOM engine phase 07 (axe-core + WCAG) |
| 08 | Functional/interaction (buttons, links, forms, modals, tabs, pagination, login/logout; controlled test data; approval for authenticated/destructive) | **Done** | DOM phase 08 + qa functional units; controlled test accounts in .drytis/cred.json; auth/destructive gating exists |
| 09 | Dynamic DOM & animation | **Done** | DOM phase 09 + server/edgeDyn + server/dynamic/safDyn |
| 10 | API & network testing (browser-observed + separately-executed authorized API tests; distinguish observed vs executed; no auth headers/cookies/secrets in evidence) | **Done (Edge) / Partial** | server/networkRuntime (Phase 10N: fetch/XHR/AJAX, failed-request detection, resource validation, console, exceptions, rejections, CORS/mixed-content, WebSocket lifecycle, SSE, timing, web vitals, size thresholds, API validation, masking, correlation, severity, evidence, dashboard, rerun). Gaps: no default apiExpectations on ordinary runs; separately-executed API test layer is capability-gated unsupported (honest) → UCB-10 |
| 11 | Backend & database validation | **GAP** | No engine layer; qa/capabilities.js marks create/update_records unsupported with owner-authorization prerequisite → UCB-08 |
| 12 | Advanced security (XSS/SQLi indicators, auth/authz, session security, HTTPS/cookies/CSP/headers/mixed content, CSRF, OWASP ZAP or equivalent; passive default; active needs authorization) | **Partial** | Rich passive/semi-active probes in qa/detectors/security.js (CSP, HSTS, cookies, exposed files, reflected/DOM XSS, SQLi indicators, CSRF, open redirect, tabnabbing, storage secrets). No OWASP ZAP integration (only sqa/catalog.js standards entry) → UCB-09 |
| 13 | Performance (navigation, DOMContentLoaded, load, FCP, LCP, CLS, INP where measurable, cross-browser comparison, no unsupported claims) | **Partial** | networkRuntime webVitals (FCP/LCP/CLS/INP with lab/field distinction and honest 'not collected') exists for the Edge/Chromium path only; Firefox has none; no cross-browser comparison → UCB-07 |
| 14 | AI-powered test case generation (11 fields, approval before risky tests, no duplicates) | **Done** | scenario-generation (11-field cases; fingerprint dedup; approval gate preserved). Gap: execution status/browser binding on cases → UCB-10 |
| 15 | AI bug detection & root-cause analysis (evidence-based, confidence scores, confirmed/potential/warning/inconclusive) | **Done** | bug-detection + RCA modules, confidence classes |
| 16 | Evidence & screenshot management (real screenshots only, console errors, redacted API responses, timestamps, browser identification) | **Done** | Screenshot store, redaction, centralized masking (Phase 10N), browser identification on evidence |
| 17 | Central cross-browser orchestration (queues, dependencies, timeouts, retries, cancellation, recovery, locks, cleanup, parallel across independent sessions) | **Partial** | Single-browser orchestration waves solid (domIntelligence/orchestration 9-module registry). crossBrowserFanout exists but env-only (QASE_CROSS_BROWSER), sequential, max 3, no Edge id, no launcher control → UCB-05 |
| 18 | Cross-browser comparison & compatibility | **GAP** | No comparison layer/classification → UCB-06 |
| 19 | QASE platform integration & unified dashboard (target URL, browser selection, viewport, scope, module selection, start/stop/retry, evidence viewing, report generation) | **Partial** | Launcher has target/scope/modules/viewport/start/stop; one browser per run enforced; no multi-browser selection → UCB-05 |
| 20 | Advanced reporting & analytics (execution/browser/defect/technical summaries, charts, trends, never skipped as passed) | **Partial** | analyticsView stat cards + CSS bars only; no trends/charts; 6+ unaligned status vocabularies → UCB-03, UCB-11 |
| 21 | Security/reliability/production readiness audit | **Partial** | Phase 14 rounds done; this scope's audit not yet run → UCB-12 |
| 22 | Complete cross-browser E2E validation | **GAP** | Suites run per-browser, never as a multi-browser matrix with comparison → UCB-12 |
| 23 | Final system audit & production approval (never approve with unresolved critical blockers) | **GAP** | prompt-d spec exists, report never written → UCB-12 |
| 24 | (not in prompt) | — | — |

## 4. Researcher gap ledger (12 findings)

1. **Backend/DB validation** — GAP. No record-persistence / referential-integrity / business-rule validation layer.
2. **OWASP ZAP** — GAP. No integration; only sqa/catalog.js standards entry.
3. **Cross-browser performance** — GAP. webVitals Edge-only; no Firefox/WebKit collectors; no comparison.
4. **Capability registry** — PARTIAL. 5 non-consolidated registries (browserEngines ENGINE_IDS, qa/capabilities.js 152 categories, connectionResult, safari/capabilities.js, browserSupportResolution BROWSER_RESOLUTIONS); no unified {name, version, OS, engine, viewport, DPR, features} record.
5. **4-browser fanout** — PARTIAL. Edge not a selectable engine id (app.js:2445 rejects engines outside {chromium,firefox,webkit} with 400); fanout env-only, max 3, sequential; no launcher toggle.
6. **Real Safari in the QA engine** — PARTIAL. Genuine W3C adapter exists and is registered (orchestration/adapterRegistry.js registers playwright/safari-webdriver/edge-playwright adapters), but qa/engine.js never drives it — engine 'safari' → WebKit engine-equivalent only.
7. **Status vocabulary** — PARTIAL. 6+ vocabularies (domPhaseExecution 8-status, capability coverage, confidence classes, finding status, report STATE_LABEL, loadExecutionStates); no unified 8-status enum; 'Skipped' absent.
8. **Traceability** — PARTIAL. Findings lack Test Case ID, standalone OS field, module label, logs reference on the finding record (run-level testCaseId exists; findings carry detector/url/viewport/selector/expected/actual/evidence/engine/fingerprint/bugRef).
9. **Launcher** — PARTIAL. No multi-browser selection, no comparison toggle.
10. **Orchestration** — PARTIAL. No multi-engine orchestrator with queues/locks across 4 browsers (single-browser waves exist).
11. **Analytics** — PARTIAL. No trends/time-series, no charts.
12. **apiExpectations** — PARTIAL. No production default wiring (only per-run overrides/tests supply it).

## 5. Module inventory (existing, preserved as-is)

| Layer | Files | Key modules |
|---|---|---|
| server/dom/ | DOM engine phases 02–06 core | inspection, shadow/frames, snapshots, layout engine |
| server/accessibility | a11y | axe-core runner, WCAG mapping |
| server/functional, server/dynamic, server/edgeDyn | functional + dynamic | interaction runner, animation filmstrips, Edge dynamic suite |
| server/runtime | runtime observation | collector (console/exceptions/rejections), securityClasses |
| server/networkRuntime | Phase 10N | 16 files (8 source + 8 test) — the Edge network/runtime validation engine |
| server/domIntelligence | orchestration | 9-module registry, bridge, api, orchestration manager/waves |
| server/safari/ | 150 files | W3C WebDriver adapter: webDriverManager, sessionManager, pageFacade, inspection/snapshot/a11y/interaction services, capabilities.js (13 areas), realAvailability TTL probe |
| server/edge/ | 38 files | connection layer, channels, launchResolver, sessionManager, cdpSession, realAvailability overlay |
| server/qa/ | QA engine | engine.js, browser.js, capabilities.js (152 categories), detectors/ (incl. security.js), crossBrowserFanout.js |
| public/ | frontend | launcher, dashboards (incl. networkRuntimeDashboard 21 metrics), findings panels, analyticsView, qaScopeCatalog |
| server/postgres/migrations | 066 migrations | additive-only discipline; next: 067 |

## 6. UCB plan (the genuine gaps only)

Twelve tickets, board #24460–#24471, one feature each:

| Ticket | Feature | Closes gap |
|---|---|---|
| #24460 UCB-01 | Master audit report & governance docs (this document) | Phase 00/01 |
| #24461 UCB-02 | Unified browser capability registry (server/browsers/registry.js) | #4 |
| #24462 UCB-03 | Unified 8-status vocabulary + finding traceability (migration 067) | #7, #8, phase 20 |
| #24463 UCB-04 | Universal connection adapter contract; 'edge' engine id; real Safari driving QA | #5, #6, phase 02 |
| #24464 UCB-05 | Multi-browser fanout launcher + orchestration | #9, #10, phases 17/19 |
| #24465 UCB-06 | Cross-browser comparison & compatibility report | #18 |
| #24466 UCB-07 | Cross-browser performance (web vitals per engine) | #3, phase 13 |
| #24467 UCB-08 | Backend & database validation (env-gated, read-only default) | #1, phase 11 |
| #24468 UCB-09 | OWASP ZAP passive integration (external, authorized) | #2, phase 12 |
| #24469 UCB-10 | API expectations production wiring + AI test-case execution binding | #12, phase 10/14 |
| #24470 UCB-11 | Advanced reporting & analytics upgrade | #11, phase 20 |
| #24471 UCB-12 | E2E multi-browser validation matrix + final audit & approval report | phases 21/22/23 |

## 7. Honest limitations (standing)

- **Real Safari requires a remote macOS WebDriver endpoint** (QASE_SAFARI_WEBDRIVER_URL). The Linux host cannot run native Safari. Without the endpoint, Safari runs on WebKit are honestly labeled engine-equivalent — never presented as real Safari.
- **OWASP ZAP requires an external ZAP service** (QASE_ZAP_URL). Absent it, the capability reports unsupported with the prerequisite — never simulated.
- **Cross-browser visual comparison cannot blindly diff screenshots across OS/fonts/viewports** — image diffs are same-engine-family, same-viewport only.
- **Board quirk:** tickets ≥ ~#21827 are invisible to list_board_tickets (create/move/update succeed) — UCB ticket ids #24460–#24471 may show only on the physical board; progress is mirrored in /workspace/.drytis/memory/ucb-progress.md.
- **Fixture ports are shared** (3317/3318/3320) — browser test suites run sequentially.
- **Performance lab metrics on Firefox/WebKit** are limited to what each engine exposes; INP is Chromium-family only and reports 'not collected' elsewhere.

## 8. Critical rules honored

- Preserve existing Chrome and Safari functionality (every UCB phase includes regression sweeps).
- Don't break Firefox/Edge integrations.
- Don't duplicate working modules (UCB layers read from existing registries, never replace them).
- No fake implementations or simulated results (honest 'unsupported' / 'not collected' everywhere).
- Honest limitation reporting (section 7).
- Incremental changes with regression testing (per-ticket regression, full sweep at UCB-12).
- Architecture audit before modifying anything (this document).
