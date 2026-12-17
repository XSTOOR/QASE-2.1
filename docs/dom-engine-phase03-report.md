# DOM Intelligence Engine — Phase 03 Final Implementation Report

**Phase:** 03 — DOM Inspection Engine (enhancement of the existing inspection core)
**Branch:** MANOJ (uncommitted at time of writing; publish on authorization)
**Tickets:** #22426 (A) · #22427 (B) · #22428 (C) · #22429 (D) · #22430 (E)
**Status:** Completed — Verified (all suites green; reviewer PASS rounds for C, D, E in progress)

## 1. Ground truth

The Phase 03 inspection core (12 modules in `server/dom/`, migration 046, ~104 tests) already existed from tickets #21545–#21550. This phase closed the verified gaps found in the Phase 01 audit, in board order, ONE ticket at a time. No CDP rewrite: extraction stays on the Playwright page surface managed by the Phase 02 connection layer — a raw-CDP rewrite would duplicate proven code for zero capability gain.

## 2. What was built, per ticket

### #22426 — Document facts and inspection metadata contract
- `server/dom/extract.js`: `probeDocument(page)` — separate page.evaluate returning doctype {name, publicId, systemId}, document.title, readyState, documentElement/head/body tags, and the page's own current URL (post-redirect truth).
- `server/dom/engine.js`: lifecycle status (`initializing` → `in-progress` → `completed`/`failed`/`cancelled`), document-probe events, connectionInfo from the Phase 02 bridge, viewport. Payload gains `document` and `metadata` sections (inspectionId, projectId, runId, executionId, testRunId, browserName, browserVersion, browserEngine, viewport, lifecycle, startedAt, completedAt).
- Tests: unit updates + `documentFacts.browser.test.js` (4) + `documentMetadata.browser.test.js` (1) on real Chromium.

### #22427 — Element fingerprints on inspection records + selector context fixes
- NEW `server/dom/inspectionFingerprint.js` (122 lines): `inspectionFingerprint` / `fingerprintInspectionRecords` — the Phase 4 fingerprint algorithm SHAPE over inspection records (identity attrs, GENERATED_VALUE filter, 80-char normalized text, parent chain, sibling ordinal, sha256). PRIMARY in priority order #id → data-testid/test/qa → name → aria-label → href. Collision detection `{stats, collisions}`.
- Fixed two real bugs: (1) `#id` primary read the raw attributes.id, bypassing the generated-value filter (hashed ids were earning 'high' confidence); (2) `siblingCounts` was declared empty and never populated — the `:nth-of-type` branch in selectors.js could never fire.
- `engine.js`: engine-level selector context (engineDuplicateIds/engineSiblingCounts); fingerprint pass over inventory + shadow records; `fingerprintCollisions` reported in the payload, never hidden; `assembleElementRecord` reuses the engine-level selector instead of rebuilding from empty sets.
- `inspection.js`: typed fields fingerprint ['string','null'], fingerprintConfidence.
- Tests: `inspectionFingerprint.test.js` (8), engine tests extended, `fingerprintEngine.browser.test.js` (1) on real Chromium — five identical `<li>Alpha</li>` produce 5 distinct fingerprints.

### #22428 — Selector status vocabulary and validation completion
- NEW `server/dom/selectorStatus.js` (116 lines): the six-status taxonomy — **valid-unique / valid-multiple / invalid / unstable / unsupported / not-verified**. `selectorStatus()` per selector; `recordSelectorStatuses()` gives {css, xpath, combined} — the **XPath validation counts, previously collected but discarded, are now consumed** (a valid-unique XPath upgrades the combined view even when the CSS path is positional); `summarizeSelectorStatuses()` aggregates over the record set with no-status records counted as not-verified.
- `selectors.js`: `validateSelectors` stamps cssStatus/xpathStatus into the validation map; O(n²) `records.find` replaced by a byId Map.
- `inspection.js`: required typed field `selectorStatuses`.
- `engine.js`: engine pass stores `cssStrategy`; records carry `selectorStatuses`; payload gains `selectorStatusSummary`.
- `diagnostics.js`: branches on `counts.cssStatus` with new kinds `unstable-selector-status` and `shadow-selector-unsupported`.
- Migration **052** (additive): fingerprint / fingerprint_confidence / selector_statuses columns on qa_dom_inspections; CHECK constraints matching the persisted jsonb shape; gen_random_uuid() DEFAULT set on the id column of qa_dom_inspections, qa_dynamic_events, qa_dom_snapshots, qa_dom_snapshot_diffs, qa_runtime_diagnostics (fixes a real off-by-one — every batched INSERT listed id without a value expression); 046's status CHECK widened for cancelled/unsupported.
- `runRepository.js`: persistDomInspection inserts the new columns; 24 expressions = 24 columns; regression test parses the generated SQL for parity.
- Tests: `selectorStatus.test.js` (8), `selectorStatuses.browser.test.js` (1) on real Chromium, migrations 5/5, runRepository 59/59.

### #22429 — Cancellation, closed-shadow reporting, frame record enrichment
- Cancellation: `signal` checked via `aborted()` — checkpoint after extraction (partial records preserved, honest 'cancelled' event), checkpoint inside the frame loop (one skip entry per remaining frame). Cancelled status = `{ inspectionStatus: 'cancelled', reasons: [...] }`; metadata.lifecycle reflects it. `INSPECTION_STATUS` gained CANCELLED/UNSUPPORTED additively.
- Closed shadow roots: in-page collector detects likely-closed hosts (custom-element tag with dash + zero light-DOM children + no text + rendered via getClientRects); `inspectShadowDom` returns `closedRoots` — reported as inaccessible, never bypassed; destroyed-context vs clean-null distinguished by a liveness probe. Payload shadow section: `{ trees, closedRoots, closedRootsNote }`.
- Frame enrichment: frame records carry a cssSelector (frame-local context) before the redaction gate; every frame record keeps its frameId.
- Tests: `shadow.test.js` (6), `settle.test.js` (7), `cancellation.test.js` (3), `cancellationFrames.browser.test.js` (2 real-Chromium tests, incl. a genuine `attachShadow({mode:'closed'})` page).

### #22430 — Engine integration, flags, verification, report
- NEW `server/dom/inspectionFlags.js`: `inspectionFlag` / `resolveInspectionMode` — the registry's declared `QASE_{QA,SQA,FOUNDER}_DOM_INSPECTION` flags are now REAL: 'true' → standalone inspection pass; 'false' → explicit opt-out (the functional engine degrades honestly: no inspection, no unverifiable verdict); unset → inherit (consumers drive inspection, today's behavior).
- `server/qa/engine.js`, `server/sqa/engine.js`, `server/founder/engine.js`: standalone read-only inspection pass (fire-and-guarded, `phaseCompleted('inspection', …)` into the DOM-Intelligence orchestrator, never alters run outcomes).
- `server/domIntelligence/api.js`: fixed the error message citing the nonexistent plural 'QASE_QA_DOM_INSPECTIONS'.
- Env keys registered through the platform tool (ids 56682–56684, default 'false' = explicit OFF is the safe deploy default; unset inherits).

## 3. Test evidence (actual counts)

| Suite | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|
| server/dom/*.test.js (full) | 275 | 253 | 0 | 22 (browser-gated) |
| server/dom/*.browser.test.js (real Chromium) | 26 | 26 | 0 | 0 |
| server/dom/inspectionMatrix.integration.test.js (15-scenario matrix) | 16 | 16 | 0 | 0 |
| server/functional/*.test.js | 171 | 123 | 0 | 48 (browser-gated) |
| server/domIntelligence/*.test.js | 62 | 58 | 0 | 4 |
| server/sqa/*.test.js | 12 | 12 | 0 | 0 |
| server/founder/*.test.js | 10 | 10 | 0 | 0 |
| server/postgres/{migrations,runRepository}.test.js | 64 | 64 | 0 | 0 |
| server/qa unit (connectionConfig/Result/Health/adaptive/browser) | 40 | 40 | 0 | 0 |

Known environmental limitations (unchanged, documented in the tracker): the 22+48 browser-gated skips need QASE_RUN_BROWSER_TESTS=1; webkit MiniBrowser cannot load libgstreamer in this container; the long QA engine integration suites hit wall-clock cancellations when run as a full block (every test passes individually).

## 4. Verification path
- Infrastructure Gate re-run: procmgr all RUNNING, preview 200 on 5173/5174.
- Reviewer rounds: #22428 PASS after fixing 3 real FAILs (migration count, CHECK shape, SQL off-by-one — the placeholder math bug was genuine, the duplicate $8 and the 16-vs-15 placeholder mismatch); #22429 PASS after WARN fixes (dead code removed, 046 CHECK widened in 052, per-frame skip entries); #22430 reviewer pending.

## 5. Restrictions honored
- No new browser instances or duplicate managers (Phase 02 surface reused throughout).
- Sensitive values never enter fingerprints, statuses, or diagnostics (triple-gated redaction; re-checked before storage).
- Honest reporting everywhere: partial data on cancellation, closed roots reported as inaccessible, not-verified never presented as valid, heuristic detection labeled as heuristic.

## 6. STOP condition
Phase 04 (snapshot/change detection) work is NOT started. Per governance, no publish/commit/push happens without explicit authorization — all changes remain in the working tree on MANOJ.
