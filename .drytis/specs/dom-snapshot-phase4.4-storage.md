# Phase 4.4 — Snapshot orchestration, storage, history, and cleanup

Branch: MANOJ. Wires Phases 4.1–4.3 into the run lifecycle and existing storage.

## Goal
A `runDomSnapshotMonitor` that captures at the right points (initial + configured checkpoints), persists via the existing runStore/postgres conventions, enforces size/count/retention policies, and never duplicates identical state.

## Files
- NEW `server/dom/snapshotEngine.js` — `runDomSnapshotMonitor({ session, runStore, bridge, cdp, repository, policy, redact })`:
  - **Capture points** (Req 2): `captureInitial()` at run start (baseline); `captureCheckpoint({ testStep, reason })` at explicit checkpoints; `captureAfterAction({ action, testStep })` for navigation/click/form/select/menu/modal/SPA-route events. Configurable triggers — default capture list: initial, after-navigation, after-action (deduped by content hash), explicit checkpoints. NO full snapshot on every minor event.
  - **Dedup**: content hash identical to the previous snapshot → skip storage, record a dedup note (unless a configured checkpoint requires it — Req 11).
  - **Policy enforcement** (Req 11/12): maxBytes per snapshot (partial + honest reason over limit), maxSnapshots per run (default 50, FIFO with recorded eviction), maxComparisonMs (comparison timeout → partial with reason), compression via a fast text compression for stored payloads (gzip level 1 when > threshold), retention — snapshots ride the run-level retention (retentionRepository precedent); cleanup removes evicted/partial-failed snapshots but NEVER evidence referenced by a finding or active investigation (checked via the findings link).
  - Storage: local `runStore.commit(session, 'dom-snapshot', { checkpoint: true, snapshot })` following records.js precedent; session.domSnapshots capped FIFO; postgres via `persistDomSnapshot` added to the run repository factory (047 migration).
  - Activity records follow the **qa_activities shape** (type 'tool', label, status running/done/failed) — researcher flagged Phase 3's dom activity shape as non-conforming; Phase 4 uses the correct one.
  - Performance instrumentation: capture time and comparison time recorded per snapshot; repeated capture does not accumulate listeners (monitor disposed with the run; cdp manager disposed via existing run lifecycle hooks).
  - Error handling per Req 5: CDP failure / browser disconnect / navigation during capture / storage error → honest failed/partial with reason, never silent skip.
- NEW `server/postgres/migrations/047_dom_snapshots.sql` — `qa_dom_snapshots` (id, org/project/run scope, FK qa_runs CASCADE, snapshotId, sequence_number, page_url, test_step, snapshot_status, captured_at, byte_size, compressed, UNIQUE dedup) + `qa_dom_snapshot_diffs` (diff report rows, org/project/run scoped, FK CASCADE, previous/current snapshot ids, counts, classification counts, status, UNIQUE). 046 conventions: strictly increasing number, sha256 checksum, authored-only header.
- MODIFIED `server/postgres/runRepository.js` — `persistDomSnapshot`, `listDomSnapshots`, `persistDomDiff`, `listDomDiffs` added to the factory return (additive only, 046 precedent).
- NEW `server/dom/snapshotEngine.test.js` — unit tests with stubbed page/cdp/runStore: initial capture, checkpoint capture, dedup skip, FIFO eviction, timeout → partial, CDP failure → failed, storage error → failed with reason, sensitive redaction at the boundary.

## Acceptance criteria
- [ ] Initial snapshot captured at run start with correct project/run/browser-session/step association.
- [ ] Identical consecutive state → deduped (no duplicate storage) unless a checkpoint forces it.
- [ ] maxSnapshots FIFO eviction recorded; maxBytes → partial with honest reason; comparison timeout → partial with reason.
- [ ] Postgres adapter additive; migration 047 follows conventions; local + postgres both work through the same monitor interface.
- [ ] No snapshot retains a sensitive value (boundary redaction test).
- [ ] Monitor adds no per-capture browser listeners (leak check in test).
- [ ] No existing QA/SQA/Founder workflow file is modified (verify via git diff in the phase report).

## Edge cases
- Navigation during capture → failed with navigation flag; the next capture after the new document loads becomes the new baseline comparison target (same-document guard in compare.js prevents cross-document fabrication).
- Storage failure mid-run → failed record + run continues (monitor never throws into the engine loop).
- Retention cleanup hits a snapshot referenced by a finding → skipped from deletion with a recorded reason.
