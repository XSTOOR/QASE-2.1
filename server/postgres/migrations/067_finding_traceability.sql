-- Qase PostgreSQL migration 067 (UCB-03 · #24462): unified test-execution
-- status vocabulary + finding traceability.
--
-- The master prompt requires every result to carry: Test Case ID, Project
-- ID, Test Run ID, browser, version, OS, URL, module, timestamp,
-- expected/actual, error, screenshot evidence, logs, defect reference —
-- and reports to use the 8 standardized statuses
-- (Not Started/In Progress/Passed/Failed/Blocked/Skipped/Inconclusive/
-- Requires Revalidation), never counting Skipped as Passed.
--
-- This migration is ADDITIVE columns on qa_findings only:
--   test_case_ref   link to the driving test case (text, nullable — legacy
--                   findings have none; run-level qa_runs.test_case_id
--                   already exists and stays authoritative for the run)
--   module          the engine module that produced the finding (nullable —
--                   distinct from category: 'layout', 'networkRuntime'…)
--   os              standalone OS field (nullable; legacy rows keep null —
--                   honest "not recorded", never backfilled by guessing)
--   logs_ref        reference to the run's log slice for this finding
--   defect_ref      bug reference (bug number / linked record)
--   execution_status unified status (nullable; the vocabulary lives in
--                   server/qa/executionStatus.js — the CHECK constraint
--                   mirrors the enum so the DB cannot drift)
--
-- No existing column changes, no backfills (absence is legitimately "not
-- recorded"), no constraint tightening on legacy rows. Browser/version/url/
-- expected/actual/timestamp already exist on qa_findings (page_url,
-- expected, actual, created_at) and in the JSON data dimension — only the
-- genuinely missing dimensions get columns.

BEGIN;

ALTER TABLE qa_findings
	ADD COLUMN IF NOT EXISTS test_case_ref text,
	ADD COLUMN IF NOT EXISTS module text,
	ADD COLUMN IF NOT EXISTS os text,
	ADD COLUMN IF NOT EXISTS logs_ref text,
	ADD COLUMN IF NOT EXISTS defect_ref text,
	ADD COLUMN IF NOT EXISTS execution_status text;

ALTER TABLE qa_findings
	DROP CONSTRAINT IF EXISTS qa_findings_execution_status_enum;
ALTER TABLE qa_findings
	ADD CONSTRAINT qa_findings_execution_status_enum
	CHECK (execution_status IS NULL OR execution_status IN (
		'Not Started', 'In Progress', 'Passed', 'Failed', 'Blocked',
		'Skipped', 'Inconclusive', 'Requires Revalidation'
	));

ALTER TABLE qa_findings
	DROP CONSTRAINT IF EXISTS qa_findings_test_case_ref_size;
ALTER TABLE qa_findings
	ADD CONSTRAINT qa_findings_test_case_ref_size
		CHECK (test_case_ref IS NULL OR length(btrim(test_case_ref)) <= 120);

ALTER TABLE qa_findings
	DROP CONSTRAINT IF EXISTS qa_findings_module_size;
ALTER TABLE qa_findings
	ADD CONSTRAINT qa_findings_module_size
		CHECK (module IS NULL OR length(btrim(module)) <= 200);

ALTER TABLE qa_findings
	DROP CONSTRAINT IF EXISTS qa_findings_os_size;
ALTER TABLE qa_findings
	ADD CONSTRAINT qa_findings_os_size
		CHECK (os IS NULL OR length(btrim(os)) <= 120);

CREATE INDEX IF NOT EXISTS qa_findings_execution_status_idx
	ON qa_findings (organization_id, project_id, run_id, execution_status);

COMMIT;
