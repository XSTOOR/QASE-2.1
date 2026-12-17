# Report 3 — Microsoft Edge browser compatibility audit

> PROMPT D final audit · generated 2026-12-17T04:43:39.389Z from `docs/edge-dom-final-audit/data/audit-data.json`
> Fresh gated execution: `docs/edge-e2e/data/run-2026-12-17T03-39-27.json` (2026-12-17T03:36:11.706Z → 2026-12-17T03:39:27.331Z, 196s, real Microsoft Edge 142.0.3595.94).
> Rule: every status below is backed by executed evidence; UI/flag/code presence alone never counts.

| Field | Value |
|---|---|
| Browser name | Microsoft Edge (branded) |
| Browser version | 142.0.3595.94 |
| Channel | stable (beta/dev/canary: NOT_INSTALLED on this host — recorded honestly) |
| Executable path | /workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge |
| Automation framework | Playwright 1.62.0 (exact pin) with executablePath = branded Edge binary; selenium-webdriver ^4.54 (Safari-remote only) |
| Connection status | Connected — full suite executed (launch ok, user agent `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0`) |
| CDP status | CDP domains detected via enable-attempt; attach/release verified; no orphan sessions (gated EDGE-CDP-B/EDGE-CDP2-B01/B02) |
| Session lifecycle | E2E-SLC-001..012 all Passed: launch, registry, contexts, tabs, navigation, disconnect, cleanup, invalid-URL honesty |
| Session cleanup | connectedAfterClose=false, leakedPagesBeforeClose=0 |

**Anti-assumption rules honored:** Playwright's default Chromium is never
reported as Edge — the launch resolver honestly returns `edge_not_available`
rather than relabeling (server/edge/channels.js); the run's executable path is
the branded msedge binary and the user agent carries `Edg/`. Unsupported
capabilities are recorded NOT SUPPORTED/INCONCLUSIVE (Safari WebDriver on this
host; non-installed Edge channels). No second automation framework was
introduced. CDP command availability is probed per session, not assumed.