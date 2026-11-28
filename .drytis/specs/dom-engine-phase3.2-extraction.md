# Phase 3.2 — DOM hierarchy extraction + element classification + property extraction

Branch: MANOJ. Services under NEW `server/dom/`. Read-only: page.evaluate collection only,
plus CDP `DOM.*` where it adds value. All in-page code self-contained (no imports/closures)
and marked with the `__qase` prefix so the inspector never audits its own artifacts
(server/qa/browser.js CURSOR_SCRIPT convention).

## Goal
Extract the full element hierarchy with parent-child references, classify elements
(Requirement 2 taxonomy: button/link/input/form/select/checkbox/radio/table/image/menu/
tab/dialog/custom), extract properties (Requirement 3: tag, id, classes, attributes,
text, inputType, placeholder, accessible name + ARIA, role/label, parent/children refs,
depth, rect, visibility, enabled/disabled, readonly, checked/selected), with
sensitive-value redaction and the full-structure vs filtered-inventory distinction.

## Files
- NEW `server/dom/extract.js` — `extractDomHierarchy(page, { limits })`: one
  `page.evaluate` walk (TreeWalker) emitting ordered element records with stable
  in-inspection ids; parent/child refs; depth; counts (discovered/inspected/excluded/
  uninspected). Batching: walk in configurable batches (default 500 nodes) to avoid
  long-task jank; no duplicate records (element id seen once).
- NEW `server/dom/classify.js` — pure classification: tag + role + interaction-type →
  `elementType`; covers the full Requirement-2 list including custom elements
  (unknown tag with interactive semantics → `custom-interactive`).
- NEW `server/dom/properties.js` — per-element property assembly incl. ARIA/accessible
  name computation (trimmed, cap length), state booleans. REDACTION: password/secret-named
  inputs, token/cookie/localStorage/sessionStorage values NEVER recorded (key names only,
  reused server/secrets.js `redact` patterns); attributes with credential-shaped names
  redacted before storage.
- NEW `server/dom/filter.js` — QA inventory filter: exclude script contents, technical
  metadata, oversized text blocks (configurable cap), browser-generated internal nodes;
  KEEP hidden interactive elements + accessibility info. Output distinguishes
  `fullTreeCount` vs `inventoryCount`.
- Tests: `extract.test.js`, `classify.test.js`, `properties.test.js`, `filter.test.js`
  (unit, fixture HTML strings where possible).

## Reuse
- pageAudit.js (server/qa/detectors/) `cssPath`/visibility predicates as the starting
  reference for in-page logic — ported, not imported (in-page code must be self-contained).
- `dom.js` duplicate-id health snapshot reused in 3.4 diagnostics.

## Acceptance criteria
- [ ] Hierarchy extraction preserves document order and parent-child links on a nested fixture (verified: for each record, children list the record id, parent ref resolves).
- [ ] All Requirement-2 element classes produced for a fixture containing every class.
- [ ] Property extraction includes ARIA/accessible name, rect, and all state booleans; password fields never carry a value; token-like attributes are redacted.
- [ ] Filter keeps hidden interactive elements, drops scripts/metadata, and reports both counts.
- [ ] Large-DOM fixture (≥5000 nodes) completes without errors and honors configurable batch size.

## Edge cases
- Element removed mid-walk → skipped with recorded reason (never stale refs presented as valid).
- `page.evaluate` throws (navigation) → inspection status PARTIAL with the failure recorded.
