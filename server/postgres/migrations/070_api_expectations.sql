-- Qase PostgreSQL migration 070 — API expectations (UCB-10, #24469).
--
-- Persists the per-run explicit apiExpectations list so the Network & Runtime
-- execution engine (step 24.5) validates the endpoints the user configured,
-- across resume/restart. Additive only — existing runs carry NULL meaning
-- "no explicit expectations" (the derived baseline path applies unchanged).
--
-- Both qa_runs AND matrix_runs get the column (064/068/069 precedent): the
-- matrix session-spawn hook forwards matrixRun.apiExpectations into the child
-- session exactly like the other engine-side selections.

BEGIN;

ALTER TABLE qa_runs
	ADD COLUMN IF NOT EXISTS api_expectations jsonb,
	ADD CONSTRAINT qa_runs_api_expectations_array
		CHECK (api_expectations IS NULL OR jsonb_typeof(api_expectations) = 'array');

ALTER TABLE matrix_runs
	ADD COLUMN IF NOT EXISTS api_expectations jsonb,
	ADD CONSTRAINT matrix_runs_api_expectations_array
		CHECK (api_expectations IS NULL OR jsonb_typeof(api_expectations) = 'array');

COMMIT;
