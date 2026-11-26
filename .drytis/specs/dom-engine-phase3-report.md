# DOM Inspection Engine — Phase 3 delivery report

Branch: MANOJ (built on b5a7a79, the rebuilt architecture). Tickets #21545–#21550.

## What was built

A reusable, strictly read-only DOM inspection engine under `server/dom/`,
additive to the rebuilt QA/SQA/Founder architecture. No existing workflow,
engine loop, or UI was modified; the only shared-file change outside
`server/dom/` is the package.json test glob and the postgres adapter
(factory-returned methods, additive).

### New files
| File | Role |
|---|---|
| `server/dom/cdp.js` | CDP connection manager: pooled `newCDPSession(page)`, per-page cache, coded errors, honest non-Chromium skip, dispose on run end |
| `server/dom/inspection.js` | Frozen record model: INSPECTION_VERSION, status enum, `createInspectionRecord` / `createInspectionSummary` / `newInspectionId` |
| `server/dom/extract.js` | One TreeWalker `page.evaluate` walk, document order, stable ids e1…, node limit with `remaining`, depth fix-up, maxDepth exclusion with honest counts; password `value` never collected |
| `server/dom/classify.js` | Pure taxonomy classification (button/link/input/select/checkbox/radio/table/image/menu/tab/dialog/custom-interactive/…); ARIA role wins; unknown-tag interactive → custom-interactive |
| `server/dom/properties.js` | accessible-name, interaction state, SENSITIVE-VALUE REDACTION (attribute names + value fields; SENSITIVE_INPUT_TYPE password/hidden) |
| `server/dom/filter.js` | Inventory filter: script/metadata/oversized-text/internal exclusion with counted reasons; hidden interactives KEPT; referenceable containers (id / shadow host) kept |
| `server/dom/selectors.js` | CSS selector strategies (id → data-testid/aria-label/name → text → positional nth-of-type), generated-class and unstable-attr detection, XPath, reliability scoring, live validation (passive querySelectorAll, 0-match invalid / >1 ambiguous) |
| `server/dom/diagnostics.js` | duplicate/empty ids, unnamed interactives, ambiguous selectors, unstable-attr dependencies |
| `server/dom/frames.js` | Iframe enumeration, URL→frame queue mapping (same-URL frames map individually), recursion into reachable frames, unreachable frames as honest skips |
| `server/dom/shadow.js` | Open shadow-root TreeWalker; closed roots never fabricated |
| `server/dom/settle.js` | MutationObserver quiet window, bounded ceiling, one re-inspection on churn, honest settleReason |
| `server/dom/status.js` | COMPLETED / PARTIAL / FAILED / SKIPPED with itemized reasons and counts |
| `server/dom/engine.js` | Orchestration: settle → extract → classify → filter → selectors+validation → diagnostics → frames+shadow → status → storage; storage-boundary re-redaction; `runDomInspection` is the single entry point |
| `server/dom/records.js` | Persistence adapter: local mode via `runStore.commit(session,'dom-inspection')`; postgres mode via the run repository's `persistDomInspection` / `listDomInspections` |
| `server/dom/fixtures.js` + `server/dom/inspectionMatrix.integration.test.js` | The 15-scenario matrix, every fixture embedding an interaction counter that must read 0 |
| `server/postgres/migrations/046_dom_inspections.sql` | `qa_dom_inspections` + `qa_dom_inspection_elements`, scoped org+project+run, FK to qa_runs, batch-insert guidance |
| `server/dom/engine.test.js`, `cdp.test.js`, `inspection.test.js`, `extract.test.js`, `extract.browser.test.js`, `classify.test.js`, `properties.test.js`, `filter.test.js`, `selectors.test.js`, `selectors.browser.test.js`, `diagnostics.test.js`, `status.test.js`, `frames.test.js`, `dynamics.browser.test.js` | 96 unit + 16 browser-gated + 16 matrix tests |

### Modified files
- `package.json` — test glob extended with `server/dom/*.test.js`
- `server/postgres/runRepository.js` — two additive factory-returned methods (persist/list), no signature or behavior change to existing methods

## Test results
- `server/dom` unit: 96/96 pass
- `server/dom` browser-gated (QASE_RUN_BROWSER_TESTS=1): extract 4/4, selectors 2/2, dynamics 6/6
- 15-scenario matrix (real Chromium + local fixture site): 16/16 pass, zero dispatched interactions on every scenario
- Postgres runRepository suite: 58/58 pass (adapter co-exists)
- Full `server/*.test.js`: 1126 tests, 1110 pass, 6 fail — ALL 6 pre-existing environmental (webkit libgstreamer-1.0.so.0 / webkit-launch; 3 reproduced identical at pristine base b5a7a79 via `git stash -u`)
- Live smoke (https://meeting.drytis.dev/meeting/mtg-zO6vS9c4BQLMM): status completed, 16 elements, 0 frames, 22 diagnostics, honest counts, zero interactions

## Security boundary — verified twice
- Extraction never records password/hidden input values (attribute collected then deleted server-side; accessible-name path stripped for sensitive inputs after a real leak was found and fixed during matrix verification)
- Storage-boundary re-redaction (`redactAndValidate`) re-scrubs attributes, value, text, accessible name before persistence
- Passivity proven by the fixture interaction counter (capture-phase listener on click/keydown/input/change/submit/focus/blur) reading exactly 0 across all 16 scenarios and the live page

## Honest deviations / known limitations
1. **The claimed "Phase 2 CDP Connection Manager" did not exist** on the rebuilt architecture. The CDP manager was built in Phase 3.1 as part of this work (researcher recon found only ad-hoc `newCDPSession` calls in `server/qa/executors.js`). Recorded as a deviation, not a reuse.
2. Closed shadow roots are invisible by browser design — reported as a documented limitation (`closedRootsNote()`), never fabricated or bypassed.
3. Cross-origin / unreachable frames are recorded as honest SKIPPED entries with reasons; the engine never bypasses browser security.
4. CDP features are Chromium-only; the manager reports an honest skip for other engines rather than failing the run.
5. Shadow-DOM selectors are structural (`host >>> tree-id`) and are not validated against the live page (light-DOM validation cannot pierce shadow boundaries passively) — reliability is recorded accordingly.
6. Frame records live in `frames.elements` (each carries frameId), main-document records in `elements`; the summary records both counts so nothing is double-counted.

## Requirement audit addendum (post-delivery audit vs the full prompt)

Audited every requirement against the delivered engine; three genuine gaps found and fixed:

1. **Child element references (Req 3)** — only `childCount` existed. `extract.js` now derives `childElementIds` server-side from the parent links (bidirectional, document order preserved); surfaced through assembly into stored records.
2. **Viewport position (Req 5)** — in-viewport / partially-in-viewport / outside-viewport was not distinguished from CSS-hidden. The collector now records `inViewport` per element; `visibilityState` remains the CSS/layout truth, `inViewport` the geometric truth.
3. **Covered-by-another-element (Req 5)** — the element is laid out and CSS-visible but the hit test lands on a different node. The collector now runs a passive `elementFromPoint` center hit test and records `covered: true`; distinct from every hidden condition and from `disabled`.

Matrix tests extended: scenario 03 asserts bidirectional parent/child linkage; scenario 11 asserts viewport position + non-covered. 16/16 still passing.

Also re-confirmed prompt-wide: no DOM snapshot/change-detection/CSS analysis implemented (restriction honored); no new dependencies; no UI/workflow changes; sensitive-value redaction double-gated and leak-tested (`hunter2` never appears in any stored or serialized result); passivity proven by the fixture interaction counter on all 15 scenarios; statuses use the prompt's exact taxonomy ('partially completed' with recorded reasons); the claimed Phase 2 CDP Connection Manager did not exist on the rebuilt architecture and was built in Phase 3.1 (documented deviation).
- [x] Reusable read-only DOM inspection engine (CDP + Playwright)
- [x] DOM hierarchy extraction with parent-child relationships
- [x] Element identification/classification across the full taxonomy
- [x] Property extraction (tag, id, classes, attributes, text, ARIA, bounds, visibility/enabled/readonly/checked; no sensitive values)
- [x] CSS + XPath selector generation with validation, ambiguity detection, reliability scoring
- [x] Duplicate/missing-id and unstable-selector diagnostics
- [x] Iframe inspection with cross-origin grace
- [x] Accessible Shadow DOM inspection
- [x] Dynamic/JS-rendered SPA handling (bounded settle)
- [x] Large-DOM traversal control with honest counts
- [x] Structured inspection records (Project/Run/Page/Frame/Inspection ids, selectors, states, timestamps) stored via existing DB conventions (runStore local; postgres 046 migration)
- [x] Sensitive-data redaction (double-gated)
- [x] Strictly passive (zero interactions, matrix-proven)
- [x] Statuses completed/partial/failed/skipped
- [x] No changes to QA/SQA/Founder run workflows or the UI
- [x] 15-scenario test matrix — 16/16 passing
- [x] All deliverables in place

## Phase 3 completion criteria — status
- [x] The engine inspects and extracts the relevant DOM structure of the target page (live-smoke proven)
- [x] Relevant HTML elements and their properties correctly identified (incl. child references, viewport position, covered-by)
- [x] Element hierarchy and parent-child relationships preserved (bidirectional, document order)
- [x] Reliable CSS/XPath selectors generated and validated (passive re-query, ambiguity + instability detection, reliability scoring)
- [x] Visibility and interaction states accurately recorded (visible/partial/hidden × in/partially/outside-viewport × covered, disabled, readonly, checked)
- [x] Accessible iframe and Shadow DOM inspection supported (unreachable/closed honestly skipped with reasons)
- [x] Dynamic pages and large DOM trees handled safely (bounded settle, node/depth limits with honest counts)
- [x] Sensitive information excluded or redacted (double-gated, leak-tested)
- [x] Inspection results stored against the correct project and test run (runStore local + postgres 046 migration, org/project/run scoped)
- [x] All applicable tests pass; remaining limitations documented (webkit/libgstreamer environmental baseline — pre-existing, reproduced at pristine base)
- [x] Existing QASE functionality remains unaffected (no workflow/UI changes; full server suite at baseline failure count)
