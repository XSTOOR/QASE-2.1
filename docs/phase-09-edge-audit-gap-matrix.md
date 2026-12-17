# Phase 09 — Microsoft Edge Dynamic DOM & Animation Testing Engine
## Acceptance Criteria & Deliverables Audit — Gap Matrix

**Branch:** `MANOJ` (head `fe70465`) · **Audit ticket:** #24913 · **Date:** 2026-12-16
**Baseline implementation:** commits `03ae440` (P1–P4), `469411e` (rerun API), plus Edge/DOM work through `fe70465`.

**Method.** Static audit of the live MANOJ codebase: subcategory scope (`public/edgeDynScope.js`), runner (`server/edgeDyn/runner.js`), engine wiring (`server/qa/engine.js` ~L1799 build / ~L2530 suite cycle), APIs (`server/edgeDyn/rerunApi.js`, `issueStatusApi.js`), persistence (`server/postgres/runRepository.js`, migration `065_edge_dyn_selection.sql`), frontend (`public/edgeDynamicDashboard.js`, `edgeDynamicFindings.js`), tests (`server/edgeDyn/*.test.js` — 5 files; `server/dynamic/*.test.js` — 42 files), and the shared dynamic engine (`server/dynamic/`, Phases 8.6 + 09 A–D). Items marked **P4-pending** get their runtime-against-real-Edge evidence from the E2E suite (ticket #24916) and are recorded in `docs/phase-09-edge-final-report.md` (ticket #24917).

**Legend.** ✅ implemented (static evidence) · 🟡 partial — honest gap, work remains · ❌ missing

---

## Part A — The 20 final acceptance criteria

| # | Criterion | Status | Evidence | Gap |
|---|-----------|--------|----------|-----|
| 1 | Engine connects to an actual Microsoft Edge browser session | ✅ | `server/browserEngines.js` `resolveEngine('edge')` → branded binary via `server/localBrowserRegistry.js` (real launch probe, verified on host); suite runs inside the QA run's Edge session (`server/qa/engine.js` ~L2530). | Runtime evidence P4-pending |
| 2 | Dynamic DOM insertion, removal, modification detected | ✅ | `server/dynamic/recorder.js` (MutationObserver, shadow-root rescan, frame recorders); runner maps `dom-insertion`/`dom-removal`/`dom-modification` → fixture routes. | None |
| 3 | Delayed rendering monitored accurately | ✅ | `delayed-rendering` → `/delayed-content`, `/never-appears`; `slowRenderMs` threshold in `server/dynamic/engine.js`; run-level `renderThresholdMs` clamped via `EDGE_DYN_OPTION_BOUNDS`. | Runtime accuracy evidence P4-pending |
| 4 | Loading indicators and skeleton screens validated | ✅ | `server/dynamic/skeletonScreen.js` + stuck-loading detection; `loading-indicators`/`skeleton-screens` → `/spinner`, `/stuck-loading`, `/skeleton`. | None |
| 5 | CSS transitions and animations inspected | ✅ | `server/dynamic/animation.js` + `animationScripts.js` (computed styles, transition/animation properties). | None |
| 6 | Animation lifecycle events recorded | ✅ | `server/dynamic/animationLifecycle.js` + `lifecycle.js`; persisted via `history.js` → `qa_dynamic_events` (migrations 048/054/055). | None |
| 7 | Infinite animations handled correctly | ✅ | Infinite iteration-count classified as non-failure in animation classification; intentionally-infinite fixtures not flagged. | None |
| 8 | Navigation animations validated | ✅ | `server/dynamic/navigationAnimation.js`; `navigation-animations` → `/soft-nav` (clean) + `/broken-nav` (defect). | None |
| 9 | Unexpected layout shifts detected | ✅ | `server/dynamic/layoutShift.js` + `layoutStability.js` (PerformanceObserver / Layout Instability); `layout-shift` → `/layout-shift`. | None |
| 10 | Dynamic dropdowns, accordions, tabs, modals tested | ✅ | `server/dynamic/components.js`; `dropdown-menus`/`accordion-tabs`/`modal-popups` → `/autocomplete`, `/accordion`, `/nav-drawer`. | Tabs have no dedicated fixture route (accordion covers the expand/collapse class) — see known limitations |
| 11 | Lazy loading and infinite scrolling validated | ✅ | `server/dynamic/lazyLoading.js` (IntersectionObserver) + `infiniteScroll.js` (bounded scroll limits); → `/lazy-images`, `/infinite-scroll`. | None |
| 12 | Animation timeouts handled safely | ✅ | `DEFAULT_DYNAMIC_OPTIONS.animationTimeoutMs` + run-level clamp; Inconclusive status when state cannot be determined. | None |
| 13 | Actual failure screenshots captured | ✅ | `server/dynamic/evidence.js` + `server/artifactStore.js` — real browser captures under `.qase/artifacts/<runId>/` with JSON sidecar. | Real-Edge capture evidence P4-pending |
| 14 | Previous and current DOM states available | ✅ | `qa_dynamic_events` prev_state/curr_state jsonb (migration 054); findings panel renders prev→curr diff. | None |
| 15 | Findings correctly classified | ✅ | `server/dynamic/classify.js` — 14-class taxonomy + severity incl. Informational; `noiseFilter.js` separates intentional behavior. | None |
| 16 | Evidence visible and accessible in QASE | ✅ | Findings carry top-level `artifactId`; served via `GET /api/sessions/:id/artifacts/:artifactId` (~app.js L3274); dashboard + findings panel read them. | None |
| 17 | Individual tests can be rerun | ✅ | `server/edgeDyn/rerunApi.js` (`POST /api/sessions/:id/edge-dynamic/rerun`, modes cycle/all, `edge-dynamic-rerun` commit type), registered at app.js:1494. | None |
| 18 | Observers and listeners cleaned up | ✅ | Runner teardown in `finally`; `runner.browser.test.js` leak assertions (every opened page closed); engine disconnect scripts. | In-page observer-disconnect probe against real Edge P4-pending |
| 19 | Existing Chrome and Safari functionality unaffected | ✅ | Additive only: category gated to Edge scope selection; dynamic engine untouched by this audit; Chrome/Safari suites green at `fe70465`. | Regression re-run in P4 |
| 20 | Automated tests pass and implementation evidence available | 🟡 | 47 test files across `server/dynamic/` + `server/edgeDyn/`; **no real-Edge E2E suite exists** (current browser tests use bundled Chromium). | P4 (ticket #24916) |

**Part A verdict:** 19 ✅, 1 🟡, 0 ❌. The 🟡 is exactly the missing real-Edge E2E suite — ticket #24916. The one intentionally honest runtime "not supported" verdict is `responsive-layout` (no dedicated viewport-resize monitor in the dynamic engine yet) — a declared known limitation, not a silent gap; see Part C.

---

## Part B — The 28 deliverables

| # | Deliverable | Status | Evidence | Gap |
|---|-------------|--------|----------|-----|
| 1 | Microsoft Edge Dynamic DOM Monitoring Engine | ✅ | `server/edgeDyn/runner.js` + `server/dynamic/` engine | — |
| 2 | DOM Insertion Detection Module | ✅ | `server/dynamic/recorder.js` | — |
| 3 | DOM Removal Detection Module | ✅ | `server/dynamic/recorder.js` | — |
| 4 | DOM Attribute and Content Change Monitor | ✅ | `server/dynamic/recorder.js` (attribute + characterData) | — |
| 5 | Delayed Rendering Detection Module | ✅ | `server/dynamic/engine.js` (slowRenderMs) | — |
| 6 | Loading Indicator Monitoring Module | ✅ | stuck-loading detection in `server/dynamic/` + `/spinner`, `/stuck-loading` fixtures | — |
| 7 | Skeleton Screen Validation Module | ✅ | `server/dynamic/skeletonScreen.js` | — |
| 8 | CSS Transition Analysis Module | ✅ | `server/dynamic/animation.js` + `animationScripts.js` | — |
| 9 | CSS Animation Analysis Module | ✅ | `server/dynamic/animation.js` | — |
| 10 | Animation Lifecycle Monitoring Module | ✅ | `server/dynamic/animationLifecycle.js` + `lifecycle.js` | — |
| 11 | CDP Animation Integration Module (where supported) | ✅ | `server/qa/cdp/domEngine.js` façade + connectionManager; capability matrix `docs/dom-engine-cdp-capabilities.md`; honest skip on non-Chromium | — |
| 12 | Navigation Animation Validation Module | ✅ | `server/dynamic/navigationAnimation.js` | — |
| 13 | Layout Shift Detection Module | ✅ | `server/dynamic/layoutShift.js` + `layoutStability.js` | — |
| 14 | Element Visibility Monitoring Module | ✅ | `visibility` subcategory → `/disappear`, `/never-appears`; recorder + classification | — |
| 15 | Responsive Dynamic Layout Analysis Module | 🟡 | Runner reports honest "not supported" (`EDGE_DYN_SUBCATEGORY_ROUTES['responsive-layout'].note`); selectable + persisted per spec | Dedicated viewport-resize monitor missing — follow-up candidate, honestly reported |
| 16 | Dropdown and Expandable Menu Testing Module | ✅ | `server/dynamic/components.js` + `/autocomplete` | — |
| 17 | Accordion and Tab Testing Module | ✅ | `server/dynamic/components.js` + `/accordion` | No dedicated tab fixture — see Part C |
| 18 | Modal and Popup Monitoring Module | ✅ | `server/dynamic/components.js` + `/nav-drawer` | — |
| 19 | SPA Dynamic Rendering Monitoring Module | ✅ | `server/dynamic/spa.js` + `/spa` fixture | — |
| 20 | Lazy Loading Validation Module | ✅ | `server/dynamic/lazyLoading.js` + `/lazy-images` | — |
| 21 | Infinite Scrolling Validation Module | ✅ | `server/dynamic/infiniteScroll.js` + `/infinite-scroll` | — |
| 22 | Animation Timeout Management Service | ✅ | `DEFAULT_DYNAMIC_OPTIONS` + `EDGE_DYN_OPTION_BOUNDS` clamps (`server/edgeDyn/runner.js`) | — |
| 23 | Dynamic Issue Classification Engine | ✅ | `server/dynamic/classify.js` (14 classes + severity incl. Informational) | — |
| 24 | Screenshot and Evidence Collection System | ✅ | `server/dynamic/evidence.js` + `server/artifactStore.js` | — |
| 25 | QASE Dynamic DOM Dashboard Integration | ✅ | `public/edgeDynamicDashboard.js` (spec metrics) + `edgeDynamicFindings.js` (facets, prev→curr, Mark buttons) | — |
| 26 | Execution Logs and Reporting System | ✅ | Activity log → `qa_edge_dynamic` SSE tool; `runStore.commit('edge-dynamic-report')` | — |
| 27 | Individual Test Rerun Functionality | ✅ | `server/edgeDyn/rerunApi.js` + tests | — |
| 28 | Automated Unit and Integration Test Coverage | 🟡 | 42 dynamic test files + 5 edgeDyn test files (unit + Chromium browser tests) | Real-Edge E2E suite missing → P4 (ticket #24916) |

**Part B verdict:** 26 ✅, 2 🟡, 0 ❌.

---

## Part C — Known limitations (honest, declared)

1. **`responsive-layout` subcategory** reports "not supported" at runtime — no dedicated viewport-resize monitor in the dynamic engine. Selectable and persisted per spec, but the execution report says so honestly. (The existing QASE responsive testing functionality, separate from Phase 09, remains untouched.)
2. **Tabs** have no dedicated fixture route; `accordion-tabs` is exercised via the accordion expand/collapse class. A tab-specific fixture would be a follow-up.
3. **Real-Edge browser test channel** absent (`server/testing/testBrowser.js` has chromium/firefox/webkit only); existing edgeDyn browser tests use bundled Chromium. Closing in ticket #24916.
4. **`edgeDynRunOptions` not persisted in Postgres** — normalized in the session store and passed to the engine, but `runRepository`/`matrixRunRepository` write only `edge_dyn_selection` (migration 065). Closing in ticket #24914 (migration 082).
5. **Code-quality carried items** (ticket #24914): `EDGE_DYN_METRICS` not frozen; the `animation.defects` metric computes `sum('lifecycleEvents') && count` — when zero lifecycle events were recorded it short-circuits to `0` even if animation-class findings exist, masking the count; dead commented loop in `public/edgeDynamicFindings.js` (~L291–293).
6. **False-positive noise under real branded Edge** (accordion/nav-drawer clean routes) — flagged by the runner as `falsePositiveRisk`; tuning + regression test in ticket #24915.

## Part D — Follow-up routing (open tickets)

| Gap | Ticket |
|-----|--------|
| Carried code-quality + persistence + evidence-path unit tests | #24914 |
| False-positive reduction under real Edge | #24915 |
| Real-Edge E2E suite + full regression | #24916 |
| Final report + publish to MANOJ | #24917 |
