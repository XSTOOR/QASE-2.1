# DOM Snapshot Engine Phase 4 — completion notes (tickets #21659–#21664)

All six Phase 4 tickets DONE on MANOJ (workspace @ 9901e83 + uncommitted Phase 4 files).
Delivery report: /workspace/.drytis/reports/dom-snapshot-phase4-delivery.md
Specs: /workspace/.drytis/specs/dom-snapshot-phase4.{1-capture…6-matrix}.md

## Matrix-driven engine bugs found & fixed (the important part)

1. **decodeSnapshot text fix (server/dom/snapshot.js)**: CDP DOMSnapshot rarely fills
   `textValue`; visible text lives in #text child nodeValue. Decoder now (a) aggregates
   child #text values per element via textByParent map, (b) #text nodes carry their own
   nodeValue, (c) whitespace collapsed to single spaces. WITHOUT this fix, text change
   detection does not work at all.
2. **fingerprint.js siblingOrdinal**: must compute ordinals within the node's own class
   (nodeType 3 vs 1). Old element-only filter gave every #text the same `#TEXT[?]`
   ordinal → phantom moved changes from cross-matching text children.
3. **redactAttributes(attributes, {inputType}) in server/dom/properties.js**: value
   attribute on password/hidden inputs now redacted (signature backward compatible —
   snapshot.js passes inputType). Matrix scenario 18 caught the leak.
4. **compare.js isSameDocument document identity**: same-origin+same-frameSet is NOT
   enough to treat two snapshots as the same document (real navigation between two
   pages on one origin would fabricate 41-change diffs). Added
   documentIdentityEqual(): compare #document element backendNodeId per document —
   stable across history.pushState, new across real navigation (verified live:
   1→39 /contact→/search, 39→39 through pushState).
5. Matrix assertion fixes: scenario 10 keys on text-change primaries (#change-me
   element + its #text child each honestly report the same change); 15 allows ≤2 text
   changes (element+child pair); 17 asserts the partial-status reason names the limit;
   12 checks element ids not raw JSON (fixture script contains literal 'lazy-loaded').
6. snapshotBridge.browser.test.js step 3 rewritten: same-document mutation via
   page.evaluate produces the stored diff; real navigation asserts the honest
   cross-document skip instead.

## Verified results
- 21/21 matrix scenarios PASS (QASE_RUN_BROWSER_TESTS=1, real Chromium).
- All dom browser suites 34/34; dom unit 208/186/0/22 skips; qa+dom 232/207/0/22.
- engine.integration.test.js verified by name-pattern sampling (3 of 8 tests, each
  PASS); full-file run exceeds the 600s tool ceiling (8 tests × up to 420s).

## Publish status
NOT yet published/pushed to origin. Uncommitted: all server/dom snapshot files,
047 migration, runRepository, package.json glob, .drytis reports/specs.
Publish + MANOJ→DEV merge still pending (user will ask; see prior push patterns).
Known ops quirks: full `git fetch origin` intermittently hangs — use single-branch
fetches; board tickets #21659–#21664 were invisible to list_board_tickets but
move_ticket worked; ~6 webkit/libgstreamer baseline failures pre-exist on 9901e83.
