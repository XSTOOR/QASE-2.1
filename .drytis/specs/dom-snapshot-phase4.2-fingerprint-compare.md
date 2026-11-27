# Phase 4.2 — Stable element fingerprints + comparison engine

Branch: MANOJ. Reuses Phase 4.1 snapshot records. This is the core diff engine.

## Goal
Multi-property element fingerprints (never only temporary CDP node IDs) and a comparison service detecting added/removed/modified/moved elements with all 12 change categories from Req 5.

## Files
- NEW `server/dom/fingerprint.js` — `elementFingerprint(node, context)`:
  - Inputs: tagName, element id (if unique), stable attributes (Phase 3 selectors.js GENERATED_CLASS/UNSTABLE_ATTR knowledge reused — exclude generated classes/dynamic ids from the fingerprint itself), accessible role+name, relevant text slice, parent fingerprint chain (bounded, cycle-safe), sibling ordinal context, stable cssSelector when available, frame/shadow-root context.
  - Output: `{ primary, secondary, hash, confidence }` — primary = stable selector/role+name key; secondary = tag+text+parent-chain; hash = sha256 of the composite; confidence high/medium/low.
  - Identical tag+similar attributes handled via the secondary match with LOWER confidence, recorded as such.
  - New element never falsely matched to an existing one: match requires either primary-equal OR (secondary-equal AND parent-chain equal); otherwise → added+removed pair with a low-confidence possible-match note, never a silent merge.
- NEW `server/dom/compare.js` — `compareSnapshots(previous, current, { noiseRules, thresholds })`:
  - Match phase: fingerprints → matched / added / removed / ambiguous.
  - Diff phase for matched pairs — the 12 categories: added, removed, modified (attributes), moved (parent changed OR rect moved beyond threshold), parent-child relationship change, text change, attribute change, CSS class change, computed style change (only whitelisted props, threshold-gated for numeric style/rect values — default thresholds: ≥4px rect, ≥2px style dimension, exact for discrete props), visibility change (derived from computed display/visibility/opacity + covered/viewport flags where Phase 3 data is present), dimensions/position change, frame/shadow-root membership change.
  - Every change record: fingerprint, previous/current element info, change type, changed properties, previous value, new value, snapshot references, matching confidence.
  - Moved-not-added-removed: a removed+added pair with matching primary/secondary fingerprints and same document → reclassified as ONE moved change. Never both.
  - Same-document guard (Req 8): different documentURL/frame set → comparison returns skipped with reason "unrelated documents", never a fabricated diff.
  - Thresholds config: `{ rectPx: 4, stylePx: 2, ignoreProps: [...] }` to avoid pixel-noise defect inflation; normal rendering variation, responsive layout, animations handled via noiseRules + thresholds.
  - Unchanged-data short-circuit: identical snapshot content hash → zero-diff result with no per-element work.
- NEW `server/dom/fingerprint.test.js`, `compare.test.js` — pure unit tests over synthetic snapshot pairs covering every category + move-reclassification + ambiguity + document guard + threshold gates + short-circuit.

## Acceptance criteria
- [ ] All 12 change categories detected with distinct records (unit-proven).
- [ ] A moved element is ONE moved change, never removed+added (unit-proven with a relocation fixture).
- [ ] Same fingerprint + different attributes → modified, not removed+added.
- [ ] Sub-threshold rect/style deltas produce no change record.
- [ ] Cross-document comparison → skipped with reason.
- [ ] Match confidence recorded on every change; ambiguous matches surface as low-confidence, never silent merges.
- [ ] Sensitive values in previous/current element info redacted at record creation (reuse properties.js).

## Edge cases
- Duplicate element ids across the tree (Phase 3 diagnostics precedent) → primary fingerprint cannot use id; falls to secondary with reduced confidence.
- Elements with identical tag + similar attributes in different parents → distinct via parent chain.
- Text nodes vs element nodes in the parallel arrays → textValue/inputValue RareStringData handled, nodeType filtered to elements.
