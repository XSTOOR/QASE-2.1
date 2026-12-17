# Cross-Page UI Consistency Intelligence Engine — Architecture Audit (UIC-01, #24543)

Source audit: researcher run 2026-12-14 (memory `ui-consistency-engine-audit.md`),
repo state MANOJ @ c422703 (plus published UCB work bceb43a). This is deliverable 1
of the customer master prompt (§2) and the basis for the UIC ticket series.

## 1. What already exists and is REUSED (no duplication)

| Capability needed | Existing module | Reuse |
|---|---|---|
| DOM element extraction (bounded, one evaluate) | `server/dom/extract.js` (TreeWalker, maxNodes 20000/maxDepth 32, rect/computed/aria/accessibleName/interactionState) | Collector conventions; record shape extended for component signals |
| Element fingerprints | `server/dom/fingerprint.js`, `server/dom/inspectionFingerprint.js` (sha256, primary/secondary/confidence) | Hashing conventions; UIC adds a COMPONENT-level fingerprint (cross-page identity ≠ per-document identity) |
| Computed-style harvest (~57 props) | `server/layout/properties.js::harvestLayout` (+ CDP fallback) | Property source for comparisons A–E |
| Viewport profiles | `server/layout/viewports.js` (desktop/laptop/tablet/mobile, QASE_LAYOUT_VIEWPORTS override) | Responsive consistency device classes |
| Screenshot diff | `server/layout/visual.js` (pngjs + pixelmatch; NO sharp in deps — none added) | Component screenshot comparison + diff overlays |
| CSS-JSON baseline w/ 1px tolerance | `server/layout/baseline.js` | Conventions only; UIC baselines are component-level with approval workflow (new) |
| Non-destructive interactions | `server/functional/actions.js` (guarded hover/focus/select/fill; destructive-label refusal) | Interactive state capture |
| Browser management | `server/qa/browser.js` (one browser per run, context-per-viewport), `server/browserEngines.js` (chromium/edge/firefox/webkit), `server/qa/runRuntime.js` (engineOverride) | Shared sessions — the UIC engine NEVER opens a second browser |
| Cross-browser fanout | `server/qa/crossBrowserFanout.js` (max 4 sequential, per-engine isolation) | Cross-browser consistency runs |
| Real Safari | `server/qa/safariQaDispatch.js` (QASE_SAFARI_WEBDRIVER_URL; honest blocked/not-configured) | Safari coverage honesty |
| Evidence storage | `server/artifactStore.js` (ART- ids, 0600, sidecars) + evidence routes in `server/app.js` | Component screenshots, diff overlays, DOM evidence |
| Sensitive-data masking | Playwright mask option (detectors/page.js), `server/qa/redact.js` | Masked input screenshots, redacted DOM evidence |
| Findings funnel + dedup | `server/qa/findings.js` (candidate/fingerprint), `server/qa/dedupe.js`, `server/qa/bugDetection/` | Consistency findings flow the same path to qa_findings |
| Orchestration | `server/qa/engine.js` cycle pattern (gate const → cycle → domIntelPhaseReports → runStore.commit '<key>-report' → addCandidates) | New 'ui-consistency-report' cycle |
| Dashboard conventions | `public/networkRuntimeDashboard.js`, `crossBrowserDashboard.js`, `layoutFindingsView.js` (compute/append pairs, textContent-only) | Dashboard module + comparison viewer |
| Approval workflow pattern | securityAuthorization (frontend confirm → payload → validator → store) | Baseline approval (owner/admin) |
| Scope category pattern | `public/backendScope.js` + `server/qa/backendScope.js`, migrations 064/069/070 | New scope category + migration 072 |

## 2. Genuine gaps (what UIC builds)

1. Component-level cross-page identity/grouping (existing fingerprints are per-document).
2. Cross-page property comparison with tolerances (existing is single-page CSS analysis).
3. Design-token aggregation/deviation analysis across pages.
4. Variant/exception/rule management + review-then-promote flow.
5. `:hover`/`:focus`/`:active` computed-state capture (does not exist — audit gap #3).
6. Responsive per-device-class consistency; cross-browser component consistency.
7. Component screenshot capture (DOM bbox) + diff overlays + history.
8. Baseline store with versions, approval, history, rollback.
9. Consistency findings + occurrence-merge dedup.
10. Orchestration cycle + dashboard + component comparison viewer + report.

## 3. Naming collision (resolved)

A legacy scope value `'ui-consistency'` ALREADY EXISTS in `public/qaScopeCatalog.js`
(line 20, friendly "UI consistency") and maps to the DOM snapshot + css_layout modules
via `server/qa/dom/coverage.js`. It is a page-level heuristic, NOT cross-page component
consistency. The new engine therefore uses the DISTINCT scope value
**`'cross-page-consistency'`** with its own category entry; the legacy scope is left
completely untouched (constraint: don't break existing functionality).

## 4. Integration points (where UIC code attaches)

- Scope catalog: `public/qaScopeCatalog.js` (new category import + ENGINE_SIDE_SCOPE_VALUES).
- API admission: `server/app.js` POST /api/sessions (+ matrix spawn path) — env gate
  `QASE_UI_CONSISTENCY_VALIDATION='true'` fail-fast 422 (backendDbSelection precedent).
- Persistence: `server/store.js` (validation + field), `server/postgresServices.js`,
  `server/postgres/runRepository.js` ($n mapping), `server/matrixService.js` +
  `server/postgres/matrixRunRepository.js` (matrix path) — migration 072 (jsonb on
  qa_runs + matrix_runs).
- Engine: `server/qa/engine.js` new gated cycle (later tickets).
- Frontend: launcher subcategory panel (`public/index.html`, `public/app.js`),
  dashboard card in `public/qaEvidenceView.js`.

## 5. Honest limits recorded up front

- Real Safari only with QASE_SAFARI_WEBDRIVER_URL; Playwright WebKit is labeled
  engine-equivalent, never "Safari".
- Screenshot diffs are pixel-based with configurable thresholds; animation/dynamic
  content is skipped with a recorded reason, never force-diffed.
- Component matching confidence below threshold → Inconclusive, never guessed.
- No new heavyweight deps (no sharp; pngjs/pixelmatch already present).
