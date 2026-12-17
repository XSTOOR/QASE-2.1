-- Qase PostgreSQL migration 072 — Cross-Page UI Consistency selection
-- (UIC-01, #24543): persists the per-subcategory Cross-Page UI Consistency
-- selection the user made in the launcher so the execution engine and
-- reports honor exactly those subcategories. Additive only — existing runs
-- carry NULL, meaning "no selection" (the env gate
-- QASE_UI_CONSISTENCY_VALIDATION and the parent scope value remain
-- authoritative).
--
-- Both qa_runs AND matrix_runs get the column (064/068/069/070 precedent):
-- matrixRunRepository RUN_COLUMNS includes ui_consistency_selection, and
-- the matrix session-spawn hook forwards matrixRun.uiConsistencySelection.

BEGIN;

ALTER TABLE qa_runs
	ADD COLUMN IF NOT EXISTS ui_consistency_selection jsonb,
	ADD CONSTRAINT qa_runs_ui_consistency_selection_values
		CHECK (ui_consistency_selection IS NULL OR jsonb_typeof(ui_consistency_selection) = 'array');

ALTER TABLE matrix_runs
	ADD COLUMN IF NOT EXISTS ui_consistency_selection jsonb,
	ADD CONSTRAINT matrix_runs_ui_consistency_selection_values
		CHECK (ui_consistency_selection IS NULL OR jsonb_typeof(ui_consistency_selection) = 'array');

COMMIT;
