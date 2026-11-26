# Phase 3.5 — Inspection engine orchestration + structured storage + security

Branch: MANOJ.

## Goal
The orchestrating engine that ties 3.1–3.4 into one reusable `inspectDom` service,
persists structured results associated with project + test run, enforces redaction at
the storage boundary, and integrates with the existing runStore WITHOUT changing
QA/SQA/Founder workflows.

## Files
- NEW `server/dom/engine.js` — `runDomInspection({ session, runStore, bridge, signal,
  limits, env })` DI-pattern like server/qa/engine.js: settle → extract → classify →
  properties → filter → selectors + validation → diagnostics → frames/shadow recursion
  → status computation → storage. Emits activities via runStore.addActivity (category
  'dom'), persists the inspection record set. Read-only enforcement: reuses the
  bridge's existing write-block route + an assertion that no input/click/submit was
  dispatched (interactions counter from the fixture/test instrumentation).
- NEW `server/dom/records.js` — persistence adapter: local runStore → store via
  `runStore.commit(session, 'dom-inspection', payload)` (durable checkpoint payload,
  follows commit contract), postgres → migration 046 (table qa_dom_inspections,
  columns per the spec §12 table, UNIQUE(organization_id, project_id, run_id,
  inspection_id), element rows bulk-inserted in batches of 500) — scoped organization_id
  + project_id + run_id exactly like the other run tables (runRepository.js:917-919
  precedent) so cross-user/test-run leakage is impossible.
- MODIFY `server/postgres/migrations/` — NEW `046_dom_inspections.sql` (+ corresponding
  insert/list functions in runRepository.js, mode-gated — local mode unaffected).
- Security boundary in engine.js: final `redactAndValidate(records)` pass — strip
  password/credential-shaped values (already excluded at extraction; storage pass
  re-checks), never persist storage/cookies/auth headers (the engine never reads them).

## Constraints (from §8)
- No UI changes; no QA/SQA/Founder Run workflow changes (engine is additive — invoked
  only by its own entry point / future DOM-Engine phases, not wired into the existing
  engines this phase); no new dependencies; no changes to unrelated tables/APIs.
- Local (default) mode MUST work fully without postgres.

## Acceptance criteria
- [ ] One call produces a full structured inspection tied to the session's project + run; records carry inspection id, element ids, statuses, timestamps.
- [ ] Local store persists and reloads the inspection; postgres mode inserts batched, correctly scoped rows (integration test where feasible, else unit on SQL shape + mapping).
- [ ] Redaction double-check: a seeded password field/token value in the fixture never appears in any persisted record (grep assertion on stored payload).
- [ ] Read-only proof: fixture's server-side interaction counter is 0 after a full inspection.
- [ ] Existing suites still pass (npm test, chunked as needed); no QA/SQA/Founder engine file modified except additive imports where required.

## Edge cases
- runStore.commit throws → inspection reported FAILED (not silently dropped).
- Postgres unavailable in postgres mode → FAILED with clear code, no partial silent loss.
