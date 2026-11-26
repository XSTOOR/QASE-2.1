# DOM Inspection Engine Phase 3 — completion state

Tickets #21545–#21550 all Done (board quirk: not visible in list_board_tickets, move_ticket works).

## Delivered
`server/dom/` engine: cdp.js (pooled CDP manager — the claimed Phase 2 manager NEVER existed on the rebuilt architecture; built in 3.1, documented as deviation in `.drytis/specs/dom-engine-phase3-report.md`), inspection.js (frozen record model, status enum 'partially completed' — WITH SPACE, not hyphen!), extract.js (TreeWalker walk, node limit + `remaining`, maxDepth exclusion, childElementIds derived server-side, inViewport [in-viewport/partially-in-viewport/outside-viewport], covered via passive elementFromPoint center hit test), classify.js, properties.js (redaction), filter.js (keeps referenceable containers: id or shadow host), selectors.js, diagnostics.js, frames.js (URL→queue mapping so same-URL iframes map individually), shadow.js, settle.js, status.js, engine.js (runDomInspection entry; assembleElementRecord passes only explicit fields — new record fields MUST be added to its conditional spread or they're dropped silently!), records.js (local runStore.commit 'dom-inspection' / postgres persistDomInspection), migration 046_dom_inspections.sql, fixtures.js + inspectionMatrix.integration.test.js (15 scenarios, 16/16).

## Real bugs found during verification (all fixed)
1. Password value leaked via `_accessibleName` — accessibleName reads element.value; fixed with valueSensitive gate + redactAndValidate scrubs _accessibleName and aria.label.
2. Both same-URL iframes mapped to ONE frame — fixed to URL→queue with shift().
3. Node limit never produced honest partial status — extraction.counts was dropped by inspectAfterSettle; now returned.
4. Password `value` attribute survived collection — nulled in-page + deleted server-side.
5. Shadow records lacked elementType → createInspectionRecord validation caught it; classify + defaults added in flattenShadowRecords.
6. childElementIds: raw extraction and filterInventory keep them, but ONLY inventory-visible parents carry them (nav container filtered out on scenario 01) — meaningful parents (form→controls, select→options) do; matrix asserts on scenario 03.

## Test baselines
- dom unit 96/96 (80 pass + 16 browser-gated skipped without env), browser-gated 12/12, matrix 16/16 (QASE_RUN_BROWSER_TESTS=1 + QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1)
- server/*.test.js: 1126 tests / 6 pre-existing environmental fails (webkit libgstreamer; 3 reproduced identical at pristine b5a7a79)
- full `npm test` exceeds the 10-min run_bash ceiling — run per-glob chunks
- qa/engine.integration.test.js + qa.test.js print a benign 'Promise resolution is still pending' warning at base too

## Live smoke
meeting.drytis.dev/meeting/mtg-zO6vS9c4BQLMM: completed, 16 elements, 22 diagnostics, 0 interactions.

## NOT yet done
Work committed nowhere — `git status`: modified package.json + server/postgres/runRepository.js, untracked server/dom/, 046 migration, report. Publish/push to origin/MANOJ still pending user request. QASE-Push-SQA-ebee732/ worktree is the preview service (service-bg-service-4182) — do not delete.
