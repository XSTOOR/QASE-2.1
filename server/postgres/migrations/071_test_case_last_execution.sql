-- Qase PostgreSQL migration 071 — test-case execution record (UCB-10, #24469).
--
-- The 11-field execution block (unified status + browser + run id) stamped on a
-- test case whenever a run executes it (reviewed AI case replay OR a plain
-- testCaseId-linked run). Fingerprint-deduped upstream; the review lifecycle is
-- untouched (separate column — content patches and reviews never touch it).
-- JSONB object, nullable; legacy rows NULL = "never executed on record".

BEGIN;

ALTER TABLE test_cases
	ADD COLUMN IF NOT EXISTS last_execution jsonb,
	ADD CONSTRAINT test_cases_last_execution_object
		CHECK (last_execution IS NULL OR jsonb_typeof(last_execution) = 'object');

COMMIT;
