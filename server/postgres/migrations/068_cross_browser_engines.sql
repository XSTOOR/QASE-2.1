-- Qase PostgreSQL migration 068 — cross-browser fan-out engines (UCB-05,
-- #24464): persists the per-run engine list the user selected in the QA
-- launcher ("Cross-browser fan-out" checkbox group) so the execution engine
-- runs those ADDITIONAL engines beyond the primary browser. Additive only —
-- existing runs carry NULL, meaning "no per-run selection" (the
-- QASE_CROSS_BROWSER_ENGINES env default remains authoritative for them).
-- Mirrors migrations 064/065 exactly.

BEGIN;

ALTER TABLE qa_runs
	ADD COLUMN IF NOT EXISTS cross_browser_engines jsonb,
	ADD CONSTRAINT qa_runs_cross_browser_engines_values
		CHECK (cross_browser_engines IS NULL OR jsonb_typeof(cross_browser_engines) = 'array');

-- Matrix runs carry the same selection from the matrix launcher payload so
-- every per-profile session spawned by the matrix orchestrator inherits it.
ALTER TABLE matrix_runs
	ADD COLUMN IF NOT EXISTS cross_browser_engines jsonb,
	ADD CONSTRAINT matrix_runs_cross_browser_engines_values
		CHECK (cross_browser_engines IS NULL OR jsonb_typeof(cross_browser_engines) = 'array');

COMMIT;
