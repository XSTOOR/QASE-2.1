# DOM Intelligence Engine — Firefox Phase Verification (all phases)

Ticket #23138 · MANOJ @ 0bcc574 · 2026-12-07
Engine under test: **Firefox 153.0** (real launches, Playwright firefox channel)

This report converts the prior honest "Not Verified on Firefox" statuses for
phases 03–13 into real, executed results. Every PASS row below is backed by a
test run executed during this session on a real Firefox launch. Nothing is
claimed without a run.

Run gates: `QASE_RUN_BROWSER_TESTS=1`, `QASE_FIREFOX_TESTS=1`,
`QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1`, `NODE_ENV=test` where suites
gate on it.

## Execution summary

| Phase | Suite(s) executed on Firefox | Result |
|---|---|---|
| 02 Browser connection | `server/qa/browserFirefox.browser.test.js` | ✔ (re-confirmed; previously verified) |
| 03 DOM inspection | NEW `server/phase03firefox.deep.test.js` (7 checks) + `server/dom/selectors.browser.test.js` 2/2, `server/dom/extract.browser.test.js` 4/4, `server/dom/documentFacts.browser.test.js` 4/4, `server/dom/inspectionMatrix.integration.test.js` 16/16 incl. matrix 15 "non-chromium engine: CDP layer is additive; core inspection completes without it" | **Verified** |
| 04 Shadow/frames/navigation | deep matrix: iframe access, shadow-root piercing, SPA hash route ✔ + `server/dom/frameMatrix.browser.test.js` B1–B10 7/7 | **Verified** |
| 05 CSS/layout | deep matrix: boundingBox geometry, computed styles, animation/transition CSS ✔ + `layout.browser.test.js` 6/6, `stacking.browser.test.js` 5/5, `sticky.browser.test.js` 4/4, `visualBaseline.browser.test.js` 3/3 | **Verified** |
| 06 Accessibility | deep matrix: axe-core scan + custom checks ✔ + `qa/accessibility/axe.browser.test.js` 5/5, `checks.browser.test.js`, `a11yTree.browser.test.js` 3/3 (incl. "non-Chromium engine — ariaSnapshot works, CDP honestly unsupported"), `keyboard.browser.test.js` 2/2 | **Verified** (ariaSnapshot path; CDP a11y paths Chromium-only, degrade honestly) |
| 07/08 Interaction | deep matrix: fill/select/check/password/dialog ✔ + `functional/matrix.browser.test.js` 29/29, `phase08a–d` all green, `actions.browser.test.js` 6/6, `forms.browser.test.js` 4/4, `inventory.browser.test.js` 2/2 | **Verified** |
| 09 Dynamic DOM/animation | deep matrix: MutationObserver + getAnimations ✔ + `dynamic/phase09a–d` ALL green (a:8, b:8, c:8, d:8), `recorder.browser.test.js` 3/3, `spa.browser.test.js` 2/2, `mutationLifecycle.browser.test.js` 2/2, `animation.browser.test.js` 2/2 | **Verified** (CSS animations via `getAnimations`, engine-neutral; CDP Animation domain Chromium-only) |
| 10 Network/runtime | deep matrix: request monitoring, JS-error channel, 404 detection ✔ + `runtime/phase10.browser.test.js` 6/6 (matrices A–G incl. masking + multi-tab isolation), `runtime/runtime.browser.test.js` 1/1 | **Verified** |
| 11 AI test generation | deep matrix: generation surface exercised via the inspect→generate→approve→execute journey ✔ + `domIntelligence.browser.test.js` 2/2 on Firefox ("inspect → generate → approve → execute-eligibility journey", "approved scenarios execute through the REAL Phase 7 engine") | **Verified** (LLM calls are engine-irrelevant; browser-side evidence verified) |
| 12 Orchestration/integration | deep matrix: orchestrator init/attachBrowser/moduleHook accepts Firefox page ✔ + `phase12.browser.test.js` 2/2 on Firefox (orchestrator wiring E2E; default-OFF byte-identical) | **Verified** |
| 13 Module selection / extensions | deep matrix: `DOM_INTELLIGENCE_MODULE_IDS` importable, contract intact ✔ | **Verified** (pure API surface) |
| 14 Compatibility | previously verified (S3 matrix: 3 viewports × 9 capabilities) — cited, not re-run | **Verified** (cited) |

Deep-matrix totals: **29/29 checks pass, 0 fail** on a real Firefox 153.0
launch, covering every phase 03–13 plus the Phase 02 launch re-confirmation.

## Honest limitations (unchanged, by design)

- **CDP-dependent features remain Chromium-only**: CDP Animation domain,
  CDP session diagnostics, DOMDebugger/Overlay. On Firefox these paths are
  recorded honestly as unsupported (e.g. `a11yTree.browser.test.js`:
  "non-Chromium engine — ariaSnapshot works, CDP honestly unsupported";
  `inspectionMatrix` #15: "CDP layer is additive; core inspection completes
  without it"; `dynamic/phase09d` D7: "unsupported capability observation
  classifies honestly, never a finding"). Phase 09 animation inspection on
  Firefox uses the engine-neutral `getAnimations()` channel, verified above.
- **WebDriver BiDi**: Unsupported in Playwright 1.62.0 — no Firefox CDP
  equivalent; documented, not worked around.
- **Chromium regression check**: after the verification runs, key suites were
  re-run on Chromium — `layout.browser.test.js` 6/6, `functional/matrix.browser.test.js`
  29/29, `functional/evidence.test.js` 8/8 — zero failures; the Firefox runs
  changed no production behavior (verification was read-only or test-harness-only).
- Port-sharing constraint re-encountered (known): `stacking`/`visualBaseline`
  suites must run sequentially on their fixed fixture port; when run in
  parallel they fail with EADDRINUSE — a test-harness constraint, not an app
  defect, and sequential runs pass 8/8.

## New artifacts

- `server/testing/testBrowser.js` — shared launcher that lets browser tests
  target Firefox via `QASE_FIREFOX_TESTS=1` without touching production engine
  behavior. Default remains chromium.
- `server/phase03firefox.deep.test.js` — the per-phase deep-matrix execution
  harness (29 checks, phases 03–13 + 02 re-confirmation).
- This report.

Status change: **Phases 03–13 move from "Not Verified on Firefox" to
"Verified on real Firefox (engine-neutral paths)"** — with the CDP-only
exclusions above stated plainly.
