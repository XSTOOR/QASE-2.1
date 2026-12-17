-- Qase PostgreSQL migration 050: DOM Intelligence review workflow for
-- agent-generated test scenarios (Phase 10, #22036).
--
-- Adds the QA-review lifecycle to test_cases: 'draft' (generated, awaiting
-- review), 'approved' (QA approved — the only state the execution path
-- accepts), 'rejected'. Default 'approved' keeps every EXISTING case
-- (manual + autogen) runnable — only new DOM-generated drafts start in
-- 'draft'. Additive, backward compatible.

BEGIN;

ALTER TABLE test_cases
	ADD COLUMN IF NOT EXISTS review_status text NOT NULL DEFAULT 'approved'
		CHECK (review_status IN ('draft', 'approved', 'rejected')),
	ADD COLUMN IF NOT EXISTS reviewed_by uuid,
	ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
	ADD COLUMN IF NOT EXISTS review_note text,
	ADD COLUMN IF NOT EXISTS dom_target jsonb
		CHECK (dom_target IS NULL OR jsonb_typeof(dom_target) = 'object');

CREATE INDEX IF NOT EXISTS test_cases_review_status_idx
	ON test_cases (organization_id, project_id, review_status)
	WHERE deleted = false AND review_status = 'draft';

COMMIT;
