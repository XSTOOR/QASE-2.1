Phase 7 (DOM Functional & Interaction Testing) complete on MANOJ @ df7e26e + working tree, tickets #21786–#21791 all Done.

## Delivered
- server/functional/ 16 modules: status/inventory/scenarios (7.1), actions/sync/revalidation (7.2), testdata/oracles/validation/classification/forms (7.3), evidence/findings (7.4), engine/functionalBridge (7.5), fixtures/matrix.browser.test.js (7.6).
- QA/SQA/Founder wiring: opt-in flags QASE_QA_FUNCTIONAL_TESTS / QASE_SQA_FUNCTIONAL_TESTS / QASE_FOUNDER_FUNCTIONAL_TESTS (default OFF, literal 'true'), attachFunctionalMonitor after createQaBrowser, functional cycle after discover (QA) / after main-response (SQA, Founder), dispose in run finally. SQA+Founder hard-wired read-only.
- Delivery report: .drytis/reports/dom-functional-phase7-delivery.md.

## Real engine bugs found by the matrix (all fixed)
1. validateSelectors ran BEFORE selectors existed on records (extraction records have no cssSelector) → empty validation map, everything 'unvalidated', ambiguity diagnostics hidden. Fixed: selectors built onto inventory records in dom/engine.js step 3a with duplicateIds context.
2. Stored CSS selector used Playwright :has-text() dialect — querySelectorAll can't parse it. Fixed in dom/selectors.js: text candidates now positional CSS path with textMatch metadata; text matching only in XPath. selectors.test.js updated.
3. Form fixture native minlength blocked submit before custom JS validation ran → removed native minlength (custom-JS-only enforcement).
4. Functional engine swallowed Phase 3 inspection failures (status 'blocked', error null). Fixed: criticalFailure → report.status 'failed', error 'DOM inspection failed: <cause>'.
5. engine.browser.test.js never closed startQaLab → process hang after pass. Fixed with lab close in finally.

## Test state
- functional unit: 171/123/0/48skip; matrix 29/29 on real Chromium; other browser suites 19/19, engine.browser 2/2; dom 208/186/0/22.
- Full npm test 2179/2122/9 fail = documented pre-existing baseline (webkit libgstreamer, postgres migration-order, engine.integration 1047s timeout); run cut at 1500s window.
- dev-regex caveat: engine.browser.test.js takes ~177s (2 tests, 113s + 60s runs are real full cycles, not hangs).

## Not yet done
- Phase 7 changes NOT committed/pushed yet (working tree: M package.json, ?? server/functional/, plus edits to server/qa|sqa|founder/engine.js, server/dom/engine.js + selectors.js, .drytis report). User has not requested push; MANOJ = origin/MANOJ @ df7e26e.
- Board quirk persists: Phase 7 tickets invisible to list_board_tickets, move_ticket works.
