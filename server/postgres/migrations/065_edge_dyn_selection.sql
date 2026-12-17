-- Qase PostgreSQL migration 065 — Edge Dynamic DOM & Animation selection
-- (Phase 09, #24366): persists the per-subcategory selection the user made
-- in the launcher for the "Microsoft Edge Dynamic DOM & Animation Testing"
-- category so the execution engine (#24367) and reports honor exactly those
-- subcategories. Additive only — existing runs carry NULL, meaning "no
-- selection" (the edge-dynamic scope value and the engine flag remain
-- authoritative). Mirrors migration 064 exactly.

BEGIN;

ALTER TABLE qa_runs
	ADD COLUMN IF NOT EXISTS edge_dyn_selection jsonb,
	ADD CONSTRAINT qa_runs_edge_dyn_selection_values
		CHECK (edge_dyn_selection IS NULL OR jsonb_typeof(edge_dyn_selection) = 'array');

-- Matrix runs carry the same selection from the matrix launcher payload so
-- every per-profile session spawned by the matrix orchestrator inherits it.
ALTER TABLE matrix_runs
	ADD COLUMN IF NOT EXISTS edge_dyn_selection jsonb,
	ADD CONSTRAINT matrix_runs_edge_dyn_selection_values
		CHECK (edge_dyn_selection IS NULL OR jsonb_typeof(edge_dyn_selection) = 'array');

COMMIT;
