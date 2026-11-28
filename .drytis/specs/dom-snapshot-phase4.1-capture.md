# Phase 4.1 — CDP DOMSnapshot capture + snapshot model + noise baseline

Branch: MANOJ. The first real consumer of the Phase 3 CDP connection manager (`server/dom/cdp.js` — no production code uses it yet, only tests).

## Goal
CDP-backed DOM snapshot capture via `DOMSnapshot.captureSnapshot` (playwright-core 1.62 protocol confirmed: `computedStyles` required, `includeDOMRects`, documents+strings shape, parallel index arrays), a frozen snapshot record model, and the noise-filter baseline shared by all comparisons.

## Files
- NEW `server/dom/snapshot.js` — `captureSnapshot({ bridge, page, cdp, cssProps, limits })`:
  - Requires `computedStyles` (protocol REQUIRED): default QA property list (display, visibility, opacity, position, width, height, margin-*, padding-*, font-size, font-weight, color, background-color, border-*-color/width); configurable via `cssProps`.
  - `includeDOMRects: true`; `includePaintOrder: false` (not needed for QA diff).
  - Honest capability handling: non-chromium → skipped result with reason (reuses `cdp.available()`); CDP command failure → failed with `DOM_CDP_COMMAND_FAILED`; navigation/destroyed-session → failed with navigation flag (matches cdp.js fatal-error set).
  - Decode: resolve string-table indices; produce per-document element records (nodeId-local, backendNodeId as reference ONLY), frameId per document, layout bounds, computed styles only from the whitelist.
  - Size/perf guard: `limits.maxNodes` (default 20000), `limits.maxBytes` (default 2 MB) — over-limit → partial with recorded reason, not silent truncation.
- NEW `server/dom/snapshotModel.js` — frozen `SNAPSHOT_VERSION '1.0.0'`, `SNAPSHOT_STATUS` enum (completed / 'partially completed' / failed / skipped — WITH SPACE, matching Phase 3's inspection status enum), `createSnapshotRecord` validation (projectId, runId, pageUrl, frameId, snapshotId, sequenceNumber, testStep, timestamp, capture status, capture reason, limits applied), `newSnapshotId(runId, seq)`.
- NEW `server/dom/noiseRules.js` — configurable ignore/normalize rules: timestamp-shaped values (regex), random ids (hash-like), animation-related changes (transition/animation transform/opacity properties), tracking attributes (data-* tracking, gtm, analytics), counters, loading indicators (`aria-busy`, spinner class tokens). Rules are data, not behavior: each `{ id, kind: 'ignore'|'normalize', pattern, description }`. `appliesTo(change)` pure predicate. **Applied rules are recorded on every comparison** (Req 10: "record which rules were applied").
- NEW `server/dom/snapshot.test.js`, `snapshotModel.test.js`, `noiseRules.test.js` — unit tests with stubbed cdp send() (completed/failed/skipped/non-chromium/partial-size), model validation, rule predicates.

## Acceptance criteria
- [ ] Snapshot capture works on a real Chromium page (browser-gated test): documents decoded, strings resolved, frame separation, computed styles limited to the whitelist.
- [ ] Non-chromium → honest skipped with reason, never a failure.
- [ ] Over-limit snapshot → partial status with reason + honest node/byte counts.
- [ ] Noise rules are data-driven and each records whether it applied.
- [ ] Sensitive attributes decoded from the string table are redacted before any record leaves `captureSnapshot` (reuse `redactAttributes`/`valueMustBeRedacted` adapted to resolved maps).

## Edge cases
- CDP session dies mid-capture (send fails with destroyed-session error) → failed with navigation flag; next send lazily re-opens (cdp.js behavior — verify with a test).
- `computedStyles` empty → protocol requires the array; pass the default list, never empty.
- String-table resolution when an index is out of range → skip the field, record a decode note, never crash.
