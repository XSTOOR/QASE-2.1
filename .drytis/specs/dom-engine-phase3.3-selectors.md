# Phase 3.3 — Selector generation + validation + reliability + identification diagnostics

Branch: MANOJ. Services under `server/dom/`.

## Goal
CSS + XPath selectors for QA automation with validation, ambiguity detection, reliability
scoring (Requirement 4) and the duplicate/missing-identifier observations (Requirement 6).

## Files
- NEW `server/dom/selectors.js` — `buildCssSelector(element, context)` (prefer
  #id > [data-test]/[aria] > semantic role+name > nth-of-type path; never dynamic
  classnames or qase-generated attrs) and `buildXPath(element, context)` (only when it
  adds value over CSS). `validateSelectors(page, records, { sample })`: re-query on the
  live page, measure match-count (0 = invalid, >1 = ambiguous, 1 = unique) and compute
  `selectorReliability` (high = unique stable strategy; medium = unique but positional;
  low = ambiguous/invalid; record the validation result).
- NEW `server/dom/diagnostics.js` — Requirement-6 observations: duplicate ids (with the
  element ids involved), empty ids, elements without ids, missing accessible names on
  interactive elements, ambiguous selectors, selectors dependent on unstable generated
  attributes, elements that cannot be uniquely identified. Each observation:
  `{ kind, severity, selector, elementIds, reason }` — record-only, NEVER modifies the page.
- Tests: `selectors.test.js`, `diagnostics.test.js` (+ integration on fixture pages).

## Reuse
- pageAudit.js cssPath lines 21-40 as the ported baseline strategy.

## Acceptance criteria
- [ ] Stable id/attr/role selectors preferred over positional; dynamic/generated classnames never used.
- [ ] Validation re-queries the live page and flags 0-match (invalid) and >1-match (ambiguous) selectors with counts.
- [ ] Reliability recorded per selector; only valid selectors are stored (invalid ones noted in diagnostics, not stored as usable).
- [ ] Duplicate ids / empty ids / missing labels / unstable-selector dependencies reported as observations on the fixture with seeded defects.
- [ ] Passive: no clicks/typing/submissions (verified by fixture interactions counter staying 0).

## Edge cases
- Selector generation failure for an element → observation recorded, element keeps hierarchy data without selectors.
- Validation on a page that navigated → PARTIAL status, validation results before navigation kept with timestamp.
