# DOM Intelligence Engine — Phase 14 S3 Compatibility Matrix (real launches)

Ticket #22768 · measured 2026-12-04 on this container by `server/qa/compatMatrix.browser.test.js` (11/11 pass, real launches: Chromium 151.0.7922.34, Firefox 153.0, WebKit-GTK 26.5 via Xvfb). Every cell below is a recorded measurement — statuses derive from actual probe results, never claims.

## Engine vs product distinction

QASE launches **engines** through Playwright (`chromium`, `firefox`, `webkit`) and branded **products** through `executablePath` when a run's environment selects one (Chrome, Edge — `server/runRuntime.js` brandedExecutablePath; Safari-platform runs resolve to the WebKit engine). This matrix covers the engine dimension with real launches. The product dimension (branded Chrome/Edge binaries) is the same engine pipeline with a different executable — recorded as **Not Tested** here because no branded binary was launched in this session; the mechanism is verified at the launch level by `resolveEngine`/`runtimePlan`.

## Verified matrix (9 cells: 3 engines × 3 viewports)

Legend: ✓ = Supported & Verified · ~ = Supported with Limitations · ✗ = Unsupported (structured honest reason) · n/a = Not Tested (in this session)

| Capability | chromium desktop | chromium tablet | chromium mobile | firefox desktop | firefox tablet | firefox mobile | webkit desktop | webkit tablet | webkit mobile |
|---|---|---|---|---|---|---|---|---|---|
| Page load / readyState | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| DOM query / text read | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Input pipeline (real input, no force) | ✓ | ✓ | ✓ | ✓ | ~¹ | ~¹ | ✓ | ✓ | ✓ |
| Select interaction | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Viewport emulation | ✓ 1440×900 | ✓ 820×1180 | ✓ 390×844 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| **DOM inspection engine** (settle→extract→classify→selectors→fingerprints) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Screenshot capture | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Console monitoring | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| **CDP** (domains, DOMSnapshot, Animation) | ✓ | ✓ | ✓ | ✗² | ✗² | ✗² | ✗² | ✗² | ✗² |

¹ **Firefox + isMobile click quirk (real, reproduced by direct probe on this container):** with `isMobile: true`, Playwright's `click()` actionability pipeline fails in Firefox ("`<html>` intercepts pointer events", 30s timeout) while the element is genuinely visible and hit-testable (`elementFromPoint` returns the button). `tap()` with `hasTouch` — real touch input — works and is used instead in the matrix test. This is an upstream Playwright/Firefox interaction, not a QASE defect; the QASE engines' real-input guarantee is preserved (tap is real input; `force: true` is never used).

² CDP is Chromium-only **by design** (Playwright `newCDPSession` is a Chromium capability). Non-Chromium engines receive structured `unsupported` results with explicit reasons (`server/qa/cdp/errors.js`) and the engine-neutral Playwright path runs instead — a run never fails from a missing CDP capability (pinned by `server/dom/snapshot.browser.test.js` "captureSnapshot skips honestly when the engine is not Chromium", 2/2 pass incl. a real Firefox launch).

## WebDriver BiDi

**Unsupported** — Playwright 1.62.0 (the project's pinned version) drives Firefox through its own protocol, not BiDi; no BiDi capability is claimed anywhere in the codebase. Firefox capability is delivered through the Playwright API layer (verified above).

## WebKit in this container

WebKit previously could not launch here (WPE headless segfault + missing GTK system libraries — recorded in the tracking doc as a known environment limitation). During S3 the WebKit-GTK bundle's system dependencies were **installed** (`install-dependencies.sh` package list, incl. libgtk-4-1, gstreamer, libgraphene) and the Xvfb display path came alive: WebKit-GTK 26.5 now launches and passes all 3 viewport cells. This upgrades the engine from "Unsupported (environment)" to **Supported & Verified (this container)**. The WPE headless path remains the documented fallback for environments without Xvfb/GTK.

## Engine registry honesty

`resolveEngine` for all three ids returns `available: boolean` and an explicit `reason` when unavailable (registry test PASS). QASE's run-time plan refuses an unavailable engine before a run exists (`ENGINE_UNAVAILABLE`) — never a silent fallback to a different engine.

## What was NOT claimed

- Branded Chrome/Edge/Safari product launches: **Not Tested** this session (mechanism exists via `brandedExecutablePath`; no branded binary launched).
- Remote/device-farm execution (BrowserStack connectOverCDP): existing capability surface, **Not Tested** this session.
- Real Android/iOS devices: **Not Tested** (no device farm configured in this environment).
