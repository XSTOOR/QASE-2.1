-- Qase PostgreSQL migration 083 (Phase 11 Edge · #24932): extend the
-- migration-061 AI test-generation CHECK constraints for the Edge track.
--
--   ai_test_case_dom_mappings.browser_scope gains 'edge' — Phase 11 Edge
--   generates test cases scoped to the Microsoft Edge engine; without this
--   every Edge mapping row would VIOLATE the constraint and the save flow
--   would fail. 'edge' is a first-class engine scope (server/qa/
--   domTestGen/schema.js ENGINE_SCOPE_IDS), not an alias of chromium.
--
--   ai_test_generation_jobs.status: unchanged vocabulary (pending/running/
--   completed/failed/cancelled). The fine-grained §14 job-state taxonomy
--   (analyzing-dom, generating-tests, partially-completed, ...) lives in
--   the job runner view only; dbStatus() maps partially-completed →
--   completed, so no constraint change is needed.
--
--   ai_test_duplicate_matches.kind: unchanged (exact/likely/related/
--   requires-review) — the Edge duplicate view uses the same vocabulary.
--
-- Non-destructive: DROP CONSTRAINT + ADD CONSTRAINT is idempotent here;
-- existing rows that satisfied the old CHECK satisfy the new one (the new
-- set is a strict superset). No data change, no backfill.

BEGIN;

ALTER TABLE ai_test_case_dom_mappings
	DROP CONSTRAINT IF EXISTS ai_test_case_dom_mappings_browser_scope_check;

ALTER TABLE ai_test_case_dom_mappings
	ADD CONSTRAINT ai_test_case_dom_mappings_browser_scope_check
	CHECK (browser_scope IS NULL OR browser_scope IN ('chromium', 'firefox', 'webkit', 'edge'));

COMMIT;
