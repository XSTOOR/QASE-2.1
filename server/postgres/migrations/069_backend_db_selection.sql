-- Qase PostgreSQL migration 069 — Backend & Database validation selection
-- (UCB-08, #24467): persists the per-subcategory Backend & Database
-- Validation selection the user made in the launcher so the execution
-- engine and reports honor exactly those subcategories. Additive only —
-- existing runs carry NULL, meaning "no selection" (the env gate
-- QASE_BACKEND_VALIDATION and the parent scope value remain authoritative).
--
-- Both qa_runs AND matrix_runs get the column (064/065/068 precedent):
-- matrixRunRepository RUN_COLUMNS includes backend_db_selection, and the
-- matrix session-spawn hook forwards matrixRun.backendDbSelection.

BEGIN;

ALTER TABLE qa_runs
	ADD COLUMN IF NOT EXISTS backend_db_selection jsonb,
	ADD CONSTRAINT qa_runs_backend_db_selection_values
		CHECK (backend_db_selection IS NULL OR jsonb_typeof(backend_db_selection) = 'array');

ALTER TABLE matrix_runs
	ADD COLUMN IF NOT EXISTS backend_db_selection jsonb,
	ADD CONSTRAINT matrix_runs_backend_db_selection_values
		CHECK (backend_db_selection IS NULL OR jsonb_typeof(backend_db_selection) = 'array');

COMMIT;
