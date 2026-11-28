# DOM Inspection Engine Phase 3 — completion state

Tickets #21545–#21550 all Done (board quirk: invisible to list_board_tickets, move_ticket works). Publish ticket #21648 Done: commit 9901e83 on MANOJ, pushed to origin/MANOJ (42 files, +3891 lines, b5a7a79..9901e83). **MANOJ→DEV merge ticket #21650 Done: DEV merge commit bc84e37 ('Merge MANOJ: DOM Inspection Engine Phase 3'), pushed to origin/DEV; 9901e83 is an ancestor of origin/DEV; rev-list origin/DEV..origin/MANOJ = 0.** Merged via a temp branch off origin/DEV (local DEV was stale — ahead 37/behind 90, left untouched); clean 'ort' merge, no conflicts. QASE-Push-SQA-ebee732/ (preview service worktree) gitignored, never committed.

## Delivered
`server/dom/` engine: cdp.js (pooled CDP manager — the claimed Phase 2 manager NEVER existed on the rebuilt architecture; built in 3.1, documented as deviation in `.drytis/specs/dom-engine-phase3-report.md`), inspection.js (frozen record model, status enum 'partially completed' — WITH SPACE, not hyphen!), extract.js (TreeWalker walk, node limit + `remaining`, maxDepth exclusion, childElementIds derived server-side, inViewport [in-viewport/partially-in-viewport/outside-viewport], covered via passive elementFromPoint center hit test), classify.js, properties.js (redaction), filter.js (keeps referenceable containers: id or shadow host), selectors.js, diagnostics.js, frames.js (URL→queue mapping so same-URL iframes map individually), shadow.js, settle.js, status.js, engine.js (runDomInspection entry; assembleElementRecord passes only explicit fields — new record fields MUST be added to its conditional spread or they're dropped silently!), records.js (local runStore.commit 'dom-inspection' / postgres persistDomInspection), migration 046_dom_inspections.sql, fixtures.js + inspectionMatrix.integration.test.js (15 scenarios, 16/16).

## Real bugs found during verification (all fixed)
1. Password value leaked via `_accessibleName` — fixed with valueSensitive gate + redactAndValidate scrubs _accessibleName and aria.label.
2. Both same-URL iframes mapped to ONE frame — fixed to URL→queue with shift().
3. Node limit never produced honest partial status — extraction.counts was dropped by inspectAfterSettle; now returned.
4. Password `value` attribute survived collection — nulled in-page + deleted server-side.
5. Shadow records lacked elementType → createInspectionRecord validation caught it.
6. childElementIds only on inventory-visible parents (form→controls, select→options) — matrix asserts on scenario 03.

## Test baselines
- dom unit 96/96 (80 pass + 16 browser-gated skipped without env), browser-gated 12/12, matrix 16/16 (QASE_RUN_BROWSER_TESTS=1 + QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1)
- server/*.test.js: 1126 tests / 6 pre-existing environmental fails (webkit libgstreamer; 3 reproduced identical at pristine b5a7a79)
- full `npm test` exceeds the 10-min run_bash ceiling — run per-glob chunks
- qa/engine.integration.test.js + qa.test.js print a benign 'Promise resolution is still pending' warning at base too

## Live smoke
meeting.drytis.dev/meeting/mtg-zO6vS9c4BQLMM: completed, 16 elements, 22 diagnostics, 0 interactions.

## Push status
MANOJ: 9901e83 (pushed). DEV: bc84e37 (merge, pushed). Both branches in sync. Not deployed to production.
