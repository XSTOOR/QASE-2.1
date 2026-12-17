-- Qase PostgreSQL migration 089 (P13-5 · #24993): per-case execution history.
--
-- Audit gap 4 (docs/phase-13-integration-audit.md:167): "No per-case
-- execution history. Single last_execution snapshot; reruns exist at
-- networkRuntime/edgeDyn/unified-executions/phase levels only."
--
-- Append-only history table: every stamped execution (qa/testCaseExecution.js
-- buildCaseExecutionRecord 11-field shape + Table A §6.1 mapped status)
-- becomes a durable row. The lastExecution snapshot on test_cases remains
-- the fast-path surface; this table is the audit-grade history with
-- original↔rerun linkage.
--
-- Status vocabulary: the 5-value case ladder + 'Cancelled' (audit Table A:
-- Cancelled is "persisted as its own value in the per-case execution
-- history ... folded to Inconclusive only in legacy single-value
-- consumers"). module_status carries the RAW orchestration module status
-- (MODULE_RESULT_STATUSES 14-value vocabulary, nullable) for traceability.

BEGIN;

CREATE TABLE IF NOT EXISTS test_case_executions (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	case_number text NOT NULL,
	execution_id text NOT NULL,
	run_id text,
	execution_status text NOT NULL CHECK (
		execution_status IN ('Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive', 'Cancelled')),
	module_status text CHECK (
		module_status IS NULL OR module_status IN (
			'Passed', 'Failed', 'Blocked', 'Skipped', 'Inconclusive', 'Not Supported',
			'Timed Out', 'Cancelled', 'Invalid', 'Errored', 'Recoverable Failure',
			'Interrupted', 'Partially Completed', 'Never Ran')),
	source text NOT NULL DEFAULT 'qa-run' CHECK (source IN ('qa-run', 'module-rerun')),
	detail text,
	expected text,
	actual text,
	error text,
	browser text,
	browser_version text,
	os text,
	url text,
	findings_count integer NOT NULL DEFAULT 0,
	fingerprint text,
	-- P13-5 original↔rerun linkage: the execution row this rerun re-runs
	-- (the ORIGINAL run's stamped execution, NOT the rerun's own row).
	rerun_of_execution_id text,
	-- P13-4 generation context present at execution time (honest copy).
	browser_channel text CHECK (
		browser_channel IS NULL OR browser_channel IN ('stable', 'beta', 'dev', 'canary')),
	dom_module text,
	executed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT test_case_executions_unique UNIQUE (execution_id),
	CONSTRAINT test_case_executions_case_fk
		FOREIGN KEY (organization_id, project_id, case_number)
		REFERENCES test_cases (organization_id, project_id, case_number) ON DELETE CASCADE
);

-- Row-level security mirrors test_cases (025): tenant-scoped reads.
ALTER TABLE test_case_executions ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'test_case_executions' AND policyname = 'test_case_executions_tenant_isolation') THEN
		CREATE POLICY test_case_executions_tenant_isolation ON test_case_executions
			USING (
				organization_id = current_setting('qase.organization_id', true)::uuid
				AND project_id = current_setting('qase.project_id', true)::uuid
			);
	END IF;
END $$;

CREATE INDEX IF NOT EXISTS test_case_executions_case_idx
	ON test_case_executions (organization_id, project_id, case_number, executed_at DESC);

CREATE INDEX IF NOT EXISTS test_case_executions_rerun_idx
	ON test_case_executions (organization_id, project_id, rerun_of_execution_id)
	WHERE rerun_of_execution_id IS NOT NULL;

COMMIT;
