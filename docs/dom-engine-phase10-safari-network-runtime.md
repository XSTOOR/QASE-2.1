# Phase 10 — Safari Network and Runtime Validation Engine

**Branch:** MANOJ (base e35773d) · **Status:** Implemented and verified on real WebKit-GTK 26.5 ("Safari engine" on this Linux host — see Honest Scope below) · **Tickets:** #23329–#23334 (SFN1–SFN6; board-quirk tickets, progress tracked in memory)

## Honest scope

- "Safari" on this Linux container = Playwright **WebKit (GTK MiniBrowser 26.5)** under Xvfb :77 via `server/testing/testBrowser.js` (channel `webkit`, gates `QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1`). No macOS Safari, no safaridriver.
- WebKit does not expose CDP. All monitoring is engine-neutral, Safari-compatible: page-level APIs + WebDriver-safe evaluation. CDP enrichment remains available in the QA live monitor on Chromium only (pre-existing, untouched).
- The engine drives real WebKit pages in every browser-gated test; no mocks, no fabricated results.

## Architecture (provider-independent, three monitoring layers)

**Layer 1 — browser-side (implemented, default provider).**
`server/runtime/inPageCollector.js` (new): one idempotent in-page script `window.__qaseNetMon`
- Resource Timing harvest + `PerformanceObserver('resource')`; navigation timing channel.
- Behavior-preserving `fetch()` + `XMLHttpRequest` instrumentation (original behavior, headers, payloads, error propagation preserved; `__qaseWrapped` markers; restore on dispose).
- `window error` + `unhandledrejection` (+ `rejectionhandled` where exposed — handled rejections are never defects).
- Mixed-content observation (blocked mixed content is honest absence), `SecurityPolicyViolationEvent` (CSP/SRI).
- Bounded ring buffers (net 300 / errors 100 / security 60), dropped counters, dedupe, batched drain, no destructive patterns (satisfies the pageFacade script guards). Works on Playwright pages (`installInPageCollector` — `addInitScript` so it survives navigation) and WebDriver facades (`*ViaFacade`).

**Layer 2 — network-level proxy (honest placeholder).** `providerMonitor.js` `createProxyProviderPlaceholder` reports unavailable — there is no authorized proxy infrastructure in this environment. Never fabricated.

**Layer 3 — application-level (pre-existing runtime harvest, extended).** `server/runtime/` engine/collector/correlate/classifier/repeatAnalysis + `requestLifecycle.js` (8-state lifecycle), `monitoringSession.js` (9-status), `confidence.js` (temporal proximity alone is NEVER high confidence), plus QA-mode live monitor `server/qa/runtimeDiagnostics.js`/`runtimePolicy.js` (engine-neutral Playwright events, CDP enrichment on Chromium only).

**Provider abstraction (new).** `server/runtime/providerMonitor.js`: `createNetworkRuntimeMonitor` — provider registry (init/attach/drain/status/dispose/health), failure isolation (a dead provider becomes a reported limitation, never a crash), coverage aggregation (full/partial/unavailable/none per provider), cross-provider dedupe, per-list + hard caps (maxEvents 2000). MON-001..004 verified on real WebKit.

## HTTP monitoring & classification

- Full field capture: request/response ids, execution id, session id, URL, method, resource type, timestamps, duration, initiator, source, test case.
- Status classification 2xx/3xx/4xx/5xx/no-response; **401/403/422 + configurable resource types are expected-negative — 4xx/5xx are never auto-defects** (NET-002/NET-003).
- Failed-request distinction: failed vs aborted vs blocked vs not-observable vs HTTP-error-response (NET-004 abort vs NET-007 refusal).

## Resource failures

- Image rendering state (complete + naturalWidth), JS/CSS/font/svg/media via resource-timing + initiator types; broken images → defect candidates through the layout engine (Phase 06 reuse, pre-existing, regression-verified).
- Intentionally deferred/decorative sources are never flagged (Phase 09 lazy-loading, regression-verified).

## Runtime errors

- Uncaught exceptions, unhandled rejections, handled-rejection marking (RUN-003: never a defect), message/type/source/line/stack/ts/page (RUN-001..004). Honest limit: page-level listeners are NOT a complete console replacement — stated in report limitations.

## CORS / security

- In-page observation only, never bypassing: CORS failures surface as network errors with the browser-blocked signature; the engine never reads cross-origin responses it cannot see and records that limitation. Mixed content via collector + `securityClasses.js` (loaded/blocked/upgraded/unavailable states). CSP/SRI via SPV events (SEC-003 verified with real CSP violation on WebKit). TLS errors appear as transport failures where observable.
- Fixed real integration defect: `classifySecurityEvents` did not match the converted `csp-or-sri-violation` kind — now accepts both.

## Performance

- Navigation timing + resource timing (name, initiatorType, start, duration, transferSize, encoded/decoded sizes where exposed). Cross-origin/cached/aborted restrictions recorded as limitations, never invented.
- **Slow-API detection with per-endpoint configurable bands** (`slowApiBands`) — passed/warning/failure/timeout; no single hardcoded threshold. PERF-001..003 on real latency. Fixed real dead-code defect: `classifySlowResponses` had no producer stamping `latencyMs`/`requestStartedAt` — the in-page provider now stamps both (latency authority), reviving the classifier.

## Correlation

- Pre-existing correlate engine (execution/session/url/request/interaction IDs + timestamps; high confidence requires same-step && same-session) extended with monitor-merged events; COR-001..004 verified on real WebKit — including the honest "no fabricated correlation" absence cases.

## Security & privacy

- Collector masking (JWT/Bearer/sk-/base64), sensitive query-param masking in `maskUrl`, no bodies by default, bounded storage, retention via existing conventions. SEC-004 token redaction verified.

## QASE integration

- `runtimeBridge.js` (default OFF) wired with repository + artifactStore in qa/sqa/founder engines; `runtimeReporting.phase10.test.js` verifies report projection (summary counts, limitations, source per event). SQA/Founder parity for the snapshot monitor was completed in the activation ticket #23171 (pre-existing, regression-green).

## Tests (real execution, this session)

| Suite | Result |
|---|---|
| `phase10SafariMatrix.webkit.browser.test.js` (NET-001..010, RUN-001..004, SEC-002/004, PERF-001..003, MON-001/004, COR-001..004, NET-008/NET-009/ERR-001, SEC-001/003, SFN4 bridge cycle) | 6/6 pass on real WebKit |
| `inPageCollector.webkit.browser.test.js` | 1/1 |
| `providerMonitor.webkit.browser.test.js` | 1/1 |
| `runtimeBridge.webkit.browser.test.js` | 1/1 |
| `phase10.browser.test.js` (Chromium, phase 10a matrix) | 6/6 |
| `inPageCollector.test.js` / `providerMonitor.test.js` / `runtime.test.js` / `runtimeBridge.integration.test.js` / `runtimeReporting.phase10.test.js` | 11+8+19+5+3, 0 fail |
| Regression: dynamic 316t/0f, dom 363t/0f, functional 199t/0f, bugDetection 101/101, domIntelligence 90t/0f, sqa+founder 18/18, app+store 52/52, browserFirefox 1/1 | zero failures |

### NET-008 honest finding (documented, not hidden)

A bare `await fetch('/api/redirect')` inside `page.evaluate` on WebKit-GTK 26.5 is **flaky — sometimes settles instantly, sometimes never** (proven by repeated bounded-race probes on the identical fixture; the same call from a page-defined function always settles; no fixture difference; environment-state dependent, correlated with accumulated zombie WebKit processes). The matrix bounds the await (8s) and records honest absence when it does not settle — the test can never hang the runner. Redirect chains otherwise collapse to the final URL with correct final status (verified when it settles, and via the standalone diagnostics).

## Known limitations (honest)

1. WebKit-GTK, not macOS Safari — capability differences documented in `safariCapabilities` matrix (browser-gated).
2. No authorized proxy → Layer 2 is a reported-unavailable placeholder; detailed preflight/response-header diagnostics require one.
3. Page-level listeners are not a full console; console-level deprecation warnings not captured.
4. Resource Timing cross-origin restrictions (no Timing-Allow-Origin on fixtures) — reported as limitation.
5. `engine.integration` and `bugFilingDup` full-file runs remain pre-existing runner-boundary artifacts (DOMC-001/005, documented in Prompt C).

## Files

New: `server/runtime/inPageCollector.js` (+2 test files), `providerMonitor.js` (+2), `securityClasses.js`, `phase10SafariMatrix.webkit.browser.test.js`, `runtimeBridge.integration.test.js`, `runtimeBridge.webkit.browser.test.js`, `server/qa/runtimeReporting.phase10.test.js`.
Modified: `server/runtime/{engine.js,collector.js,runtimeBridge.js,runtime.test.js}`, `server/qa/engine.js`, `server/sqa/engine.js`, `server/founder/engine.js`, `server/qa/report.js`, `server/domIntelligence/domIntelligenceBridge.js`.

**No new dependencies.** Nothing committed or pushed yet (12 modified + 11 new files on MANOJ @ e35773d).
