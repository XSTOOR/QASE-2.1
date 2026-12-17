# Phase 05 — Safari DOM Snapshot and Change Detection Engine

**Tickets:** #23804–#23808 · **Specs:** `.drytis/specs/safari-05-*.md`
**Catalog:** `safari-dom-05` (15-phase ladder, catalog v3.0.0), dependencies `[4]`
**Governing principle:** a DOM change is DATA, never an auto-defect. Classification is
ten-way separated, filtering is default-OFF and never category-global, and every
capture/comparison/storage failure is reported honestly on the record — never masked.

## 1. Architecture — 14 modular services over one browser seam

Phase 05 reuses the Safari ladder's established seams instead of building a parallel
pipeline:

- **Capture** runs over the Phase 01 `pageFacade.evaluate()` (script-length cap 2,000,000
  bytes, destructive-script blocklist, origin allowlist) — no CDP, no Chromium APIs, and
  WebKit is never claimed as Safari.
- **Comparison / classification / reporting** reuse the pure Chrome-era layers verbatim
  (`server/dom/` `compare.js`, `fingerprint.js`, `changeClassify.js`, `noiseRules.js`,
  `diffReport.js`, `snapshotModel.js`) — the Safari layer only bridges and annotates.
- **Persistence** rides the existing dual store: local `runStore.commit(session,
  'dom-snapshot' | 'dom-snapshot-diff' | 'dom-snapshot-run')` and postgres
  `repository.persistDomSnapshot/persistDomDiff` (real `{ runId, payload }` signatures,
  migration 047 tables `qa_dom_snapshots` / `qa_dom_snapshot_diffs`). Safari payloads are
  tagged `browser: 'Safari'`; no new tables.
- **Error handling** centralizes through the module-local honest-status contracts
  (partially completed / failed / skipped, reason + code on every record) and the
  fire-and-guarded stage pattern in the run service.

| Service (user spec name) | Module | Ticket |
|---|---|---|
| DOMSnapshotService | `server/safari/snapshotService.js` (+ `snapshotScript.js`) | #23805 |
| SnapshotMetadataService / snapshot engine | `server/safari/snapshotEngine.js` | #23805 |
| DOMFingerprintService | `server/dom/fingerprint.js` (reused) + decode bridge in `snapshotService.js` | #23805 |
| DOMComparisonService | `server/safari/snapshotCompare.js` (wraps `dom/compare.js`, + sibling-reorder detection) | #23806 |
| DOMChangeDetectionService / run orchestrator | `server/safari/snapshotRunService.js` | #23808 |
| MutationObserverService | `server/safari/snapshotObserver.js` | #23806 |
| ElementStateMonitoringService | `server/safari/stateMonitor.js` | #23806 |
| LayoutChangeDetectionService | `server/safari/layoutMonitor.js` | #23806 |
| DOMChangeClassificationService | `server/safari/snapshotClassify.js` | #23807 |
| DOMChangeFilteringService | `server/safari/snapshotFilter.js` | #23807 |
| SnapshotStorageService | `server/safari/snapshotStorage.js` | #23807 |
| SnapshotHistoryService | retention/history inside `snapshotStorage.js` (`list`, `applyRetention`, `comparisonPair`) | #23807 |
| DOMDifferenceReportService | `server/safari/snapshotReport.js` + API `snapshotApi.js` | #23807 |
| InspectionErrorHandler | honest-status contracts across all modules (`snapshotModel.js` statuses reused) | all |

## 2. Capture contract (2.1 / 2.2)

`SAFARI_DOM_SNAPSHOT_SCRIPT` (in `snapshotScript.js`, read-only by construction — verified
by `assertSnapshotScriptReadOnly`) performs a bounded, dual-config-limited walk:

- per element: tag, ids, classes, attributes (redacted), direct text, parent/child ids,
  position rect, visibility state, interactive flag, ARIA role + accessible name;
- open Shadow DOM folds into the main document with a `/shadow` context suffix;
  same-origin iframes recurse as `/frame<segment>` contexts and become their own document
  in the decoded snapshot; cross-origin frames surface ONLY as restriction records;
- dual value capture: `valueAttribute` (HTML attribute) vs runtime `valueProperty` —
  sensitive inputs are redacted at decode (`password` type, sensitive-shaped names);
- pre/post structural digests bracket every capture — a mismatch marks the snapshot
  `partially completed` with `SAFARI_SNAPSHOT_MUTATED_DURING_CAPTURE`;
- element/depth limits truncate honestly (`SAFARI_SNAPSHOT_LIMIT_HIT`,
  `counts.discovered` reports the true page total).

Triggers (config vocabulary, alias `navigation` → `after-navigation`):
`initial, after-navigation, before-action, after-action, form-submit, readiness,
dynamic-wait, mutation-batch, scheduled, checkpoint, end-of-run`. Dedup is by content
hash; `checkpoint` and `end-of-run` are forced (never deduped); a `minIntervalMs` window
skips non-forced triggers honestly. Repeated captures of an unchanged page never
interfere with it (the passive `__qaseInteractionCounter` fixtures prove zero dispatched
events).

## 3. Detection (2.3–2.7)

- **Comparison**: `createSafariSnapshotComparator` wraps `compareSnapshots` (13 change
  categories, MATCH_CONFIDENCE taxonomy, incremental pair cache) with
  `compareTimeoutMs`, noise-rule pass-through, and Safari-added sibling-reorder
  detection: same child SET in a different order under one parent collapses to ONE
  `reordered` change (ambiguous parents are skipped honestly, never guessed).
- **MutationObserver**: `snapshotObserver.js` installs SEPARATE observers for the
  document, each open shadow root, and each same-origin iframe document (cross-origin
  frames only as restrictions). Records carry root kind + contextId + timestamps; the
  buffer is batched (`mutationBatchMs` / `mutationBatchMax`), deduped, closed on
  navigation, and reinitialized post-navigation; stop/dispose disconnect everything.
- **State monitoring**: `diffInteractiveState` diffs checked/disabled/value (property vs
  attribute reported separately)/selection/expanded/modal/visibility between snapshots.
- **Layout monitoring**: `diffLayout` compares rects + computed styles with a
  configurable `layoutThresholdPx` (default 8px) — sub-threshold shifts are filtered,
  over-threshold yield exactly one change, containment is flagged.

## 4. Classification, filtering, storage, reports (2.8–2.11)

- **Classification** (`snapshotClassify.js`): ten categories — expected, structural,
  content, attribute, interactive-state, visibility, layout, dynamic-update,
  potential-defect, security-relevant. Every change carries changeId, snapshot pair,
  fingerprint, category, previous/current values, timestamps, executionId, detection
  source, confidence, and a classification reason. A change NEVER auto-becomes a defect:
  `potential-defect` requires unexpected structural evidence AND no expected-behavior
  context; uncertain stays uncertain.
- **Filtering** (`snapshotFilter.js`): eight individually-toggleable rules (timestamps,
  animations, ads, tracking attributes, css-selector, attribute-level, layout threshold,
  text normalization), default ALL OFF. Security-relevant changes survive any rule
  (override). Every filtered change is counted and recorded in the exclusion-rule
  history with the rule + reason — never silently dropped. Category-level global ignore
  is deliberately not offered.
- **Storage/history** (`snapshotStorage.js`): dual backend (runStore or postgres
  repository), content-hash idempotency, FIFO retention `retentionPerRun` that evicts
  dependent diffs with their snapshots (no orphans), diff ids unique per
  (snapshot, baseline) pair, persist failures surfaced as `stored-with-failure` with the
  in-memory record surviving.
- **Difference reports** (`snapshotReport.js`): structured report with identity, snapshot
  pair, element counts, category counts, potential-defect/security-relevant counts,
  filtering section (filteredCount + excludedByRule + exclusion history), restriction
  records, and the ambiguous section. Surfaced read-only via `GET /api/safari/dom-snapshots`,
  `GET /api/safari/dom-snapshots/:id`, `GET /api/safari/dom-diffs`, `GET /api/safari/dom-diffs/:id`,
  `POST /api/safari/dom-diffs/compare` (role-gated owner/admin/developer/viewer; honest
  empty states; 409 on cross-document comparison).

## 5. Configuration — `QASE_SAFARI_SNAPSHOT_*` (env keys 57409–57418)

| Key | Default | Meaning |
|---|---|---|
| `QASE_SAFARI_SNAPSHOT_ENABLED` | false | master gate |
| `QASE_SAFARI_SNAPSHOT_MAX_ELEMENTS` | 20000 | per-capture element budget |
| `QASE_SAFARI_SNAPSHOT_MAX_DEPTH` | 60 | walk depth |
| `QASE_SAFARI_SNAPSHOT_TRIGGERS` | initial,after-navigation,readiness,checkpoint,end-of-run | allowed trigger set |
| `QASE_SAFARI_SNAPSHOT_MIN_INTERVAL_MS` | 1000 | dedup/min-interval window (forced triggers exempt) |
| `QASE_SAFARI_SNAPSHOT_RETENTION_PER_RUN` | 50 | FIFO retention |
| `QASE_SAFARI_SNAPSHOT_COMPARE_TIMEOUT_MS` | 2000 | comparison ceiling |
| `QASE_SAFARI_SNAPSHOT_MUTATION_BATCH_MS` | 500 | observer batch window |
| `QASE_SAFARI_SNAPSHOT_MUTATION_BATCH_MAX` | 200 | observer batch size |
| `QASE_SAFARI_LAYOUT_THRESHOLD_PX` | 8 | layout-change threshold |

Filter toggles follow `QASE_SAFARI_SNAPSHOT_FILTER_*` (`TIMESTAMPS`, `ANIMATIONS`,
`ADS`, `TRACKING_ATTRIBUTES`, `BY_SELECTORS`, `BY_ATTRIBUTES`, `LAYOUT_UNDER_THRESHOLD`,
`NORMALIZED_TEXT` — all default OFF).

## 6. Honest status ledger

| Aspect | Status |
|---|---|
| Snapshot capture, dedup, partial/limit/mutation honesty | Verified — real WebKit (SAF-DOM-0530–0533) + 22 unit tests |
| Comparison, reorder, move-vs-recreate | Verified — real WebKit (CMP-001/002) + 12 unit tests |
| MutationObserver (document/shadow/frame, navigation reinit) | Verified — real WebKit (MUT-001–003) + unit tests |
| State + layout monitoring | Verified — real WebKit (STATE-001, LAY-001) + unit tests |
| Classification + filtering + storage + reports + API | Verified — 17 unit tests + 3 real-HTTP API tests + browser tests (FILTER/STORE/HIST) |
| Run-service orchestration | Verified — 11 labeled-fake unit tests (SAF-DOM-0580–0590) |
| Performance / leak | Verified — PERF-001, LEAK-001 real WebKit (bounded capture, no observer leak after dispose) |
| Real Safari (macOS WebDriver endpoint) | NOT AVAILABLE on this host — phases ≥2 remain `Blocked` / environment_not_available until `QASE_SAFARI_WEBDRIVER_URL` exists; nothing is fabricated |

Known limitations (honest): date-shaped text (m/d/yyyy) is not normalized by the shared
noise rules at the compare layer (only ISO/clock/epoch shapes are); text-mode inputs with
sensitive-shaped *names* but non-password types are handled at decode per the codebase-wide
`dom/properties.js` convention; cross-origin iframes remain restricted by browser policy
by design.

## 7. Test suites

- `snapshotConfig.test.js` (SAF-DOM-0501–0506) · `snapshotService.test.js` (0510–0525) ·
  `snapshotDetection.test.js` (0540–0551) · `snapshotClassify.test.js` (0560–0576) ·
  `snapshotApi.test.js` (0572–0574) · `snapshotRunService.test.js` (0580–0590) — unit.
- `snapshotService.webkit.browser.test.js` (SAF-DOM-0530–0533),
  `snapshotDetection.webkit.browser.test.js` (MUT/CMP/STATE/LAY),
  `snapshotLifecycle.webkit.browser.test.js` (PERF-001, ERR-001/002, STORE-001,
  HIST-001/002, FILTER-001–003, LEAK-001, engine lifecycle) — real WebKit, gated
  `QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1`, honest environment_not_available skip
  otherwise.
- PEC suite (`server/domPhaseExecution/pecSuite.mjs`): 15 passed / 0 failed / 1 deferred,
  live against the running server with real login + CSRF.
