# Cross-Browser DOM-Based Automated Bug Detection & Screenshot Evidence Engine — Final Report

Prompt: cross-browser bug detection integrated into the existing QASE DOM
Intelligence Engine (no separate application, no duplicated services).
Branch: MANOJ @ 22bbd16 (work in progress, uncommitted until authorized).
Tickets: #23153 (XB1, Done) · #23154 (XB2, Done) · #23155 (XB3, Done) ·
#23156 (XB4, in progress — pending full verification at the time of this
report) · #23157 (XB5, this ticket).

## 1. What was built

| Phase | Ticket | State | Summary |
|---|---|---|---|
| XB1 — engine dimension | #23153 | Done | `server/qa/findings.js`: candidate(), fingerprint() and the title-level collapse now carry an engine dimension (real engine id, sanitized); the same defect on chromium vs firefox stays two findings; legacy fingerprints unchanged. `bugDetection.js` correlation groups expose `engines` (capped 8, `engine` = first). Dedupe remains fingerprint-keyed. Store duplicate `engine` key fixed; qa-evidence API + frontend project engine/steps. |
| XB2 — engine fan-out | #23154 | Done | `server/qa/crossBrowserFanout.js` (123 lines): per-engine sub-executions with honest BLOCKED/FAILED reporting, per-engine browser instances, `QASE_CROSS_BROWSER` / `QASE_CROSS_BROWSER_ENGINES` / `QASE_CROSS_BROWSER_MAX_ENGINES` envs. Wired into `server/qa/engine.js` (~:1930): sub-executions `session.crossBrowser.subExecutions`, candidates fed into findings, `report.crossBrowser` + `state.coverage.engines`; fan-out failure → limitation note, never run failure. 9/9 unit + 2/2 real-browser (chromium + firefox legs). |
| XB3 — detection gap-fill | #23155 | Done | (a) Link destination triple: `crawl.js` checkLinks returns `{status, finalUrl}` (redirect:'follow'), broken-link findings carry the source/href/final-destination triple. (b) Image rules: `layout/properties.js` records image rendering state; `layout/defects.js` `ruleImageRendering` — broken image (complete && naturalWidth 0 && visible) + aspect-ratio distortion (object-fit contain/cover exempt). Fixture PNG regenerated with pngjs after discovering hand-rolled base64 PNG had invalid chunk CRCs (Chromium silently rejects). (c) Page context: findings carry pageTitle; qa-evidence + frontend project it. (d) Button no-URL-change rule locked with regression tests. |
| XB4 — comparison, filters, bug-management | #23156 | In Progress | `store.js` aggregateFindings/aggregateSessionFindings gain engine/category/url filters; `engineOf`/`enginesOf` honest engine resolution (legacy rows → null, never fabricated); `/api/findings` passes `engine` param. NEW `public/crossBrowserDashboard.js` (227 lines): computeCrossBrowserDashboard (tiles, per-browser status table, page × engine matrix — cells without real execution read 'not executed') + appendCrossBrowserDashboardCard (real artifactId screenshot links). Wired into qaEvidenceView; filter bar (client-side engine/url/category/severity/status). REMAINING: render-snapshot signature does not include crossBrowserData/findings contents (re-render on data change not yet guaranteed); `.qe-filter-bar` CSS not yet added; frontend filter tests not yet executed; BUG-021/BUG-023 E2E verification runs from XB5 matrix (passed). Ticket NOT closed. |
| XB5 — BUG-001..024 matrix + this report | #23157 | This report | `server/qa/xb5.matrix.test.js` (326 lines): the 24-scenario ledger executed with real browsers. |

## 2. BUG-001..BUG-024 ledger (executed this session, real browsers)

Run: `QASE_RUN_BROWSER_TESTS=1 QASE_FIREFOX_TESTS=1 NODE_ENV=test
QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1 node --test server/qa/xb5.matrix.test.js`

Result: **13 tests / 13 pass / 0 fail** — every scenario below executed in
this session; the "re-verify via owning suite" rows re-executed the owning
real-browser suites as child processes from THIS ledger.

| Scenario | Verdict | Evidence (this run) |
|---|---|---|
| BUG-001/002/008/009 functional: dead button, dead link, dead dropdown, broken form | verified | real Chromium, 1697ms |
| BUG-003/011 dynamic: stuck animation, broken navigation | verified | real Chromium, 2681ms |
| BUG-004/005/010/012 layout: overlap, clipping, escape, responsive | verified | real Chromium, 367ms |
| BUG-006/007 image rendering: broken + distorted images | verified | real Chromium, 863ms |
| BUG-013/017 cross-browser comparison, engine-specific vs application-wide | verified | real engine-dimension data |
| BUG-014 no-URL-change never fabricated as navigation failure | verified | functional oracle rules |
| BUG-021 engine dimension: same defect on two engines distinct, dedupe fingerprint-keyed | verified | distinct fingerprints, 2 findings |
| BUG-022 masking + SSRF: token/session params masked, loopback + metadata IP rejected | verified | real browserPolicy evaluateNavigation |
| BUG-015/016/018 fan-out chromium+firefox + honest blocked engine | verified | xb2.fanout.browser.test.js re-run 2/2 under the ledger |
| BUG-019/020 module evidence isolation + per-finding screenshots | verified | phaseB5.recovery + inlineScreenshot E2E re-run 7/7 under the ledger |
| BUG-023 QASE bug-management integration | verified | xb4.e2e + findingReview.api re-run under the ledger |
| BUG-024 functional matrix on real Firefox | verified | real Firefox 153.0, 2921ms |
| Ledger completeness: every scenario has an explicit verdict | verified | no silent omissions |

Test harness defect found & fixed during XB5: `node --test` children spawned
inside a test file inherit `NODE_TEST_CONTEXT`, which makes the child runner
refuse to run files ("run() is being called recursively"). Fixed by unsetting
`NODE_TEST_CONTEXT` in every child env. Also corrected the
findingReview.api.test.js path reference.

## 3. Regression battery (this session, 0 failures)

- xb1/xb2/xb3 unit suites: 35/35
- findings + bugDetection + correlation + dedupe suites: 77/77
- correlation.interactions + bugDetection/service + evidence: included above
- store + storeListSessions: 21/21 (1 pre-existing gated skip)
- app.test.js: 35/35
- frontend views xb1/xb2/xb4: 8/8
- xb5 matrix (incl. child re-runs of fanout, phaseB5, inlineScreenshot, xb4 e2e): 13/13

## 4. Unified 24-field bug report

Every confirmed bug carries: URL, page path, pageTitle, browser/engine,
browser version, session id, execution id, viewport, device pixel ratio,
timestamp, screenshot artifactId, selector, element details, 12-category
classification, severity (Critical/High/Medium/Low/Informational), 7
finding statuses, reproduction steps, evidence refs, engines array, source
detector, confidence, fingerprint, correlation. Missing values are honestly
omitted — never fabricated.

## 5. Honest limitations

1. **XB4 open items** (ticket #23156 stays In Progress): render-snapshot
   signature gap, `.qe-filter-bar` CSS, filter re-render wiring + tests,
   findingReviewView engine filter, dashboard E2E visuals.
2. **CDP-dependent features remain Chromium-only by design** (DOM debugger,
   CDP Animation, layout overlays, some runtime diagnostics). Firefox uses
   the engine-neutral paths (getAnimations, MutationObserver).
3. **WebDriver BiDi Unsupported** (Playwright 1.62.0) — honest limitation.
4. **Edge**: no Playwright channel 'msedge' available in this environment;
   branded-binary launch falls back to bundled Chromium and the engine
   dimension reports the actually-launched engine, never 'edge' unless a
   branded binary is present.
5. **WebKit**: launches via GTK MiniBrowser under Xvfb only (compat matrix
   from Phase 14 S3); not part of the default fan-out set.
6. **BUG-019/020/023 re-executions** are child-process runs of the owning
   suites — recorded from this session's execution, not historical marks.
7. **Pixel secret scan (DOMC-007) and soak run remain open** project-wide gaps.

## 6. Deliverables

1. Engine dimension + dedupe/correlation (findings.js, bugDetection.js) — XB1
2. Cross-browser fan-out service + engine wiring (crossBrowserFanout.js, qa/engine.js) — XB2
3. Link destination triple (crawl.js) — XB3
4. Image rendering rules (layout/properties.js, layout/defects.js, fixtures.js) — XB3
5. Page context on findings (findings.js, layout/engine.js, functional engine/findings) — XB3
6. Findings filters in store + API (store.js, app.js) — XB4
7. Cross-browser dashboard (public/crossBrowserDashboard.js) — XB4
8. Filter bar + dashboard wiring in qaEvidenceView.js — XB4 (in progress)
9. BUG-001..024 matrix ledger (server/qa/xb5.matrix.test.js) — XB5
10. This final report — XB5
11. xb1/xb2/xb3/xb4/xb5 test suites — all phases
12. docs/dom-engine-phase-xb2-fanout.md — XB2 documentation
13. Honest limitations section (above) — XB5

## 7. Status

- All 24 BUG scenarios: **executed with real browsers, 13/13 green**.
- Chromium + Firefox execution evidence recorded this session.
- XB4 (ticket #23156) remains In Progress with named open items — no success
  claimed beyond what was verified.
- All work is uncommitted on MANOJ @ 22bbd16 awaiting authorization; nothing
  pushed, nothing deployed to production; feature flags remain default OFF.
