-- Qase PostgreSQL migration 064 — Network & Runtime selection (Phase 10N,
-- #24353): persists the per-subcategory Network & Runtime Validation
-- selection the user made in the launcher so the execution engine
-- (#24354) and reports honor exactly those subcategories. Additive only —
-- existing runs carry NULL, meaning "no selection" (the engine flag and
-- the parent scope value remain authoritative).

BEGIN;

ALTER TABLE qa_runs
	ADD COLUMN IF NOT EXISTS network_runtime_selection jsonb,
	ADD CONSTRAINT qa_runs_network_runtime_selection_values
		CHECK (network_runtime_selection IS NULL OR jsonb_typeof(network_runtime_selection) = 'array');

-- Matrix runs carry the same selection from the matrix launcher payload so
-- every per-profile session spawned by the matrix orchestrator inherits it.
ALTER TABLE matrix_runs
	ADD COLUMN IF NOT EXISTS network_runtime_selection jsonb,
	ADD CONSTRAINT matrix_runs_network_runtime_selection_values
		CHECK (network_runtime_selection IS NULL OR jsonb_typeof(network_runtime_selection) = 'array');

COMMIT;
