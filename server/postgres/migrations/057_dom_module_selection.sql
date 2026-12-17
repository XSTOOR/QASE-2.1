-- Qase PostgreSQL migration 057 — DOM Intelligence module selection
-- (#22953, REQUIRED PROMPT A §11): persists the per-module DOM Intelligence
-- selection the user made in the launcher so the central orchestrator (and
-- reports) can honor exactly those modules. Additive only — existing runs
-- carry NULL, meaning "no narrowing" (flags/scope remain authoritative).

ALTER TABLE qa_runs
	ADD COLUMN IF NOT EXISTS dom_module_selection jsonb,
	ADD CONSTRAINT qa_runs_dom_module_selection_values
		CHECK (dom_module_selection IS NULL OR jsonb_typeof(dom_module_selection) = 'array');

-- Matrix runs carry the same selection from the matrix launcher payload so
-- every per-profile session spawned by the matrix orchestrator inherits it.
ALTER TABLE matrix_runs
	ADD COLUMN IF NOT EXISTS dom_module_selection jsonb,
	ADD CONSTRAINT matrix_runs_dom_module_selection_values
		CHECK (dom_module_selection IS NULL OR jsonb_typeof(dom_module_selection) = 'array');
