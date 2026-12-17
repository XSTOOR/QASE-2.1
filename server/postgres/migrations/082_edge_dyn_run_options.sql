-- Qase PostgreSQL migration 082 — Edge Dynamic DOM run options (Phase 09,
-- #24914): persists the clamped run-level options (monitoringDurationMs,
-- animationTimeoutMs, renderThresholdMs, viewportWidth, viewportHeight) the
-- user set in the launcher for the "Microsoft Edge Dynamic DOM & Animation
-- Testing" category. Until now the options lived only on the in-memory
-- session (memory/JSON mode) and were dropped on Postgres reload. Additive
-- only — existing runs carry NULL, meaning "engine defaults". The session
-- store clamps values at admission; the QA engine and rerun API re-clamp
-- on use, so the column holds an already-clamped object.

BEGIN;

ALTER TABLE qa_runs
	ADD COLUMN IF NOT EXISTS edge_dyn_run_options jsonb,
	ADD CONSTRAINT qa_runs_edge_dyn_run_options_object
		CHECK (edge_dyn_run_options IS NULL OR jsonb_typeof(edge_dyn_run_options) = 'object');

-- Matrix runs carry the same options from the matrix launcher payload so
-- every per-profile session spawned by the matrix orchestrator inherits
-- them (matrixService already forwards edgeDynRunOptions on the record).
ALTER TABLE matrix_runs
	ADD COLUMN IF NOT EXISTS edge_dyn_run_options jsonb,
	ADD CONSTRAINT matrix_runs_edge_dyn_run_options_object
		CHECK (edge_dyn_run_options IS NULL OR jsonb_typeof(edge_dyn_run_options) = 'object');

COMMIT;
