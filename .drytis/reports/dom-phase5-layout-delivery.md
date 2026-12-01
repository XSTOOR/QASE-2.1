# DOM Intelligence — Phase 5 CSS & Layout Testing Engine
## Delivery Report (#22116, #22117, #22118)

**Status: Completed.** All work landed on MANOJ, verified green.

## What was delivered

### #22116 — Land and stabilize the layout WIP layer
- Committed the in-flight `server/layout/*` tree (10 modified + 3 untracked files, incl.
  `baseline.js`, `classify.js`, `compare.js`) and its QA/SQA/Founder bridge wiring.
- Fixed 2 stale unit tests (bridge version literal `1.0.0` → `monitor.version`;
  ellipsis fixture missing the harvested `truncIntent: true` flag) — 18/18 → 26/26.
- Completed finding records: every rule now maps to one of the 14 spec defect
  categories (`specCategory`), carries `priority` via `priorityFor()`
  (Critical→urgent, High→high, Medium→normal, Low→low), and attaches `capturedAt`.

### #22117 — Missing rules + honest gaps closed
- `ruleSiblingMisalignment` — Alignment Issue: consensus baseline (top/bottom edge)
  within a sibling group of 3+, single outlier beyond ±4px tolerance.
- `ruleUnusualSpacing` — Spacing Issue: zero vertical gap between stacked controls
  flagged, tight-but-nonzero gap informational.
- `ruleElementContentOverflow` — Container Overflow (all elements, not images only):
  `scrollWidth > clientWidth` / `scrollHeight > clientHeight`.
- Stacking: evidence descriptor records z-index/position context (evidence-string
  route, documented limitation).
- CDP CSS path remains available (`cdpComputedStyle`) but the harvest path
  (Playwright evaluate) is the default; documented as deliberate.

### #22118 — 20-scenario browser validation matrix
`server/layout/layout.matrix.test.js` — 20/20 green on real Chromium
(gated `QASE_RUN_BROWSER_TESTS=1 NODE_ENV=test`). Matrix:

| # | Scenario | # | Scenario |
|---|---|---|---|
| S1 | clean page → zero findings | S11 | sticky nav overlay NOT a defect |
| S2 | overlapping interactive detected | S12 | animated element excluded |
| S3 | clipped text, ellipsis exempt | S13 | large DOM honest capped signal |
| S4 | element outside viewport | S14 | sibling misalignment detected |
| S5 | horizontal overflow | S15 | password redacted in harvest |
| S6 | responsive break only at mobile | S16 | 51 computed properties per element |
| S7 | hidden element (display:none) | S17 | responsive cycle (createQaBrowser) |
| S8 | child escapes container | S18 | snapshot-diff → layout-relevant records |
| S9 | intended scroll vs clipped | S19 | cross-viewport disappearance (informational) |
| S10 | flex/grid structural sampling | S20 | clean diff → no records |

New fixtures: `/m/hidden`, `/m/container-escape`, `/m/scroll-areas`,
`/m/flex-grid`, `/m/sticky-nav`, `/m/animated`, `/m/large-dom` (1200 buttons),
`/m/misaligned` (inline-block + vertical-align for a true misalignment),
`/m/password` (redaction). The misalignment fixture initially produced no
finding because inline buttons ignore margin-top — fixed with
`vertical-align: top`, which is the honest DOM behavior the rule targets.

## Verification evidence
- `server/layout/layout.test.js` — 26/26 (unit, incl. new alignment/spacing/
  element-overflow rules and spec-category mapping tests)
- `server/layout/layout.matrix.test.js` — 20/20 (real Chromium)
- `server/layout/layout.browser.test.js` — 6/6 (real Chromium, pre-existing)
- `QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1` fixture origin allow-listed.

## Honest limitations
- CDP computed-style path unused by default (Playwright evaluate harvest is
  cross-engine and already returns 51 properties per element).
- Stacking Issue evidence is descriptor-based, not a rendered stacking-context
  tree reconstruction.
- Alignment rule requires ≥3 siblings to define a consensus baseline — pairs
  are unverifiable by definition and produce no finding (honest skip, not a
  false negative).

## Files
- `server/layout/{fixtures,properties,defects,classify,compare,baseline,
  responsive,layoutBridge,engine,internal,status}.js` (+ tests)
- New: `server/layout/layout.matrix.test.js`
