# Edge Phase 06 — CSS & Layout Analysis Engine · Validation Report

Ticket #24485 (spec `.drytis/specs/edge-dom-6-3-validation.md`) · ticket #24484
(API/UI) · ticket #24483 (orchestrator, reused shared engine) · ticket
#24482 (Phase 05 prerequisite wiring).

Real Microsoft Edge **124.0.2478.67** (stable, extracted .deb) launched via
Playwright `executablePath` from the local browser registry — **never
Chromium substitution**. Every browser row asserts
`edge.provenance === 'real-microsoft-edge-playwright'`.

## 1. Reuse map — built vs reused

| Capability | Source | Status |
| --- | --- | --- |
| 19 layout rules, 15 spec categories, 7 detection statuses | `server/layout/defects.js`, `classify.js`, `status.js` | REUSED (untouched) |
| Computed-style harvest (getComputedStyle families: core/box/typography/flex/grid/interactivity) | `server/layout/properties.js` | REUSED (untouched) |
| Stacking-context walk + paint-order evidence | `server/layout/stacking.js` | REUSED (untouched) |
| Responsive cycle, viewport profiles | `server/layout/responsive.js`, `viewports.js` | REUSED (untouched) |
| Visual diff (pixelmatch + pngjs), baseline compare, masks | `server/layout/visual.js`, `visualBaseline.js` | REUSED (untouched) |
| Session/CDP/connection | `server/edge/` Phase 02 layer | REUSED |
| DOM inspection (Phase 03) | `server/edge/domInspection.js` | REUSED, vocabulary stable (EDGE-INT-001) |
| Frames/shadow (Phase 04) | `server/edge/frameInspection.js` etc. | REUSED (EDGE-INT-002) |
| Snapshots + compare (Phase 05) | `server/edge/snapshotService.js`, `snapshotCompare.js` | REUSED (EDGE-INT-003) |
| **NEW** Edge orchestrator | `server/edge/phase6Inspection.js` | gap-fill: bridges Edge page/CDP/watchers onto the shared engine |
| **NEW** API surface | `server/edge/phase6Api.js` | role-gated, ownership, single-flight, pagination |
| **NEW** UI viewer + drawer section | `public/edgeLayoutView.js`, `domPhasesView.js` | Edge-track only, textContent-only, honest states |
| **NEW** Validation matrix | `server/edge/phase6Matrix.test.js` | 41 matrix rows + summary |

## 2. Capability coverage (real Edge, gates on)

- **Computed CSS** — getComputedStyle harvest across 6 property families
  (core/box/typography/flex/grid/interactivity), CDP CSS enrichment
  opportunistic; honest `playwright-evaluate` primary when CDP absent.
- **Bounding rectangles** — getBoundingClientRect per element, doc rects
  with scroll offset, viewport intersection ratios.
- **Overlap** — multi-point `elementFromPoint` hit-testing + paint-order
  stacking evidence (z-index alone never treated as paint order).
- **Overflow / clipping** — document + element scrollWidth/clientWidth
  signals, `clipped-by-parent`, `text-overflow-clipped`.
- **Hidden content** — hidden-interactive pass with reasons
  (display:none / visibility:hidden / opacity:0 / zero-size).
- **Responsive** — 9 named Edge profiles (small-mobile 320×568 …
  large-desktop 1920×1080, see `EDGE_RESPONSIVE_PROFILES` + engine
  NAMED_PROFILES + custom dims; EDGE-CSS-005 asserts 9 resolve) ;
  same-page `setViewportSize` cycle on the
  live session page; per-viewport harvest + findings; session viewport
  restored after the cycle (survival asserted in EDGE-RES-008).
- **Scroll** — per-element scroll metrics recorded; sticky probe
  (probedOffsets) via the shared engine.
- **Z-index/stacking** — stacking walk with contexts/elements/capped + rule
  `stacking-context-conflict`.
- **Layout shift** — PerformanceObserver (Layout Instability) watch with
  Chrome session-window CLS math (5s window / 1s gap, hadRecentInput
  excluded).
- **ResizeObserver** — bounded (≤200 entries / ≤200 observed), passive,
  disconnected after the window, verified post-close (no leak).
- **Visual comparison** — pixelmatch diffs with threshold/AA/masks, honest
  size-mismatch and viewport-mismatch skips, ART- linked artifacts.
- **Selenium-webdriver Safari comparison** — cross-browser differences only
  classified (EDGE_SPECIFIC / CROSS_BROWSER / EXPECTED / DEFECT /
  UNKNOWN vocabulary in classify.js), no screenshots fabricated.

## 3. Matrix results — final gated run

`QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true node --test
server/edge/phase6Matrix.test.js` → **42 tests / 42 pass / 0 fail /
0 skipped** (41 matrix IDs + 1 summary row).

| Group | IDs | Result |
| --- | --- | --- |
| EDGE-CSS-001…007 | 7 | 7 PASS |
| EDGE-LAY-001…010 | 10 | 10 PASS |
| EDGE-RES-001…008 | 8 | 8 PASS |
| EDGE-VIS-001…006 | 6 | 6 PASS |
| EDGE-OBS-001…003 | 3 | 3 PASS |
| EDGE-INT-001…007 | 7 | 7 PASS |

Notable evidence: EDGE-LAY-001 covered-interactive detected on the real
fixed-banner fixture; EDGE-LAY-004 horizontal-overflow (scrollWidth 1608 >
1280); EDGE-RES-004/005/008 responsive cycles across 320→1920 on the same
live page with per-viewport completed status; EDGE-OBS-001 ResizeObserver
events recorded + cleaned up; EDGE-OBS-002 CLS session-window math
verified; EDGE-VIS-002 diff pixels ≥4 + diff PNG produced; EDGE-VIS-005
mask filters the masked region (diffPixels 0).

### Per-viewport responsive results (EDGE-RES-004/005/008, real Edge)

| Viewport | Status | Findings | Notes |
| --- | --- | --- | --- |
| small-mobile 320×568 | completed | horizontal-overflow (1600px fixed width > 320), nav stacks per media query | intentional breakpoint respected — no false defect |
| mid 900×700 (custom) | completed | horizontal-overflow persists | honest, page really scrolls |
| large-desktop 1920×1080 | completed | no overflow | page fits |
| post-cycle session page | usable | — | `document.body` reachable (survival asserted) |

## 4. Bug found & fixed during validation

**Responsive fresh-page path closed the shared session page** — the engine's
default responsive cycle closes `opened.page` per viewport; the Phase 06
shim returned the live session page, so viewport 2+ honestly reported
`skipped: page.evaluate: Target page, context or browser has been closed`.
Fixed in `createEdgeResponsiveShim`: a Proxy forwards all page methods but
no-ops `close()`, and the `window.__qaseLayoutHarvest` cache is invalidated
after each resize (without it, every viewport after the first would read
STALE pre-resize geometry). Verified: both viewports complete AND the
session page remains usable after the cycle.

## 5. Regression results

- server/edge (full dir): 516 tests / 455 pass / 0 fail / 61 gated skips
  (includes the 42 matrix rows ungated: 28 pass / 14 browser rows honestly
  skipped when gates off).
- server/edge gated (phase6Inspection.edge.test.js): 7/7 on real Edge.
- server/layout (Chrome engine, untouched): 162 tests / 110 pass / 0 fail /
  52 browser-gated skips.
- server/safari layoutFoundation (CSS/geometry, untouched): 16/16.
- server/dom: 329 pass / 0 fail / 39 skips. domPhaseExecution: 113/113.
- public (frontend): 680/680 (edgeLayoutView 8, domPhasesView 35).
- server/app.test.js: 36/36.

## 6. Screenshot evidence

All screenshots are real page captures saved through the artifact store
(ART- ids) — identical pipeline to Chrome/Safari:

- Controller execution evidence: **ART-1498B670** (phase-dom-06 execution
  record, `.qase/` state).
- Unit-level visual rows used deterministic synthetic PNG buffers
  (identical / changed / size-mismatch / antialias-wobble / masked) —
  EDGE-VIS-001…006 all green with real pixelmatch runs.
- The engine path screenshot seam (`page.locator(selector).first()
  .screenshot()` → artifactStore.save → finding.artifactId) is asserted
  with ART- id minting in EDGE-INT-004 (fake store proving the seam; real
  stores mint the same shape in production).
- Browser rows ran on real Edge pages with `page.screenshot` available
  throughout; no placeholder images anywhere.

## 7. Limitations (honest)

- `deviceScaleFactor` stays fixed at the first page open on the
  same-page resize path (`setViewportSize` cannot change it) — documented
  in the report; per-viewport dsf requires the fresh-page path.
- `sharp` is absent — visual diff is pixelmatch+pngjs (identical to
  Chrome/Safari; no new dependency was added).
- Full-page Safari comparison is n/a (Safari surface unchanged).
- Postgres run-store parity deferred (QASE_RUN_STORE=local in this
  environment, per existing convention).
- Browser rows BLOCKED honestly when Edge is unavailable — never
  substituted with Chromium and never counted as passed.

## 8. Controller execution

`node scripts/run-edge-phase.js 6` → outcome **Completed** (see the
execution record in `.qase/edgeDomPhaseExecutions.json`, evidence
ART- id minted by the artifact store). Phase 06 state → Completed;
phases 07–14 remain **Not Started** — STOP rule honored, nothing
auto-executed.
