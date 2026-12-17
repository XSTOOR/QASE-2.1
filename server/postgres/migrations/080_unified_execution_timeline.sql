-- Qase PostgreSQL migration 080 — Unified executions staged timeline
-- (DAE F19, #24693).
--
-- One nullable JSON column on the unified_executions parent: the staged
-- timeline document (buildStagedTimeline shape — ordered, honest stage
-- rows per site, derived from recorded children rows at completion).
-- Derived data, written once at the parent's final setStatus; the
-- children/targets/budget columns remain the source of truth.
--
-- Tenant scoping unchanged (078's composite FK + index already cover the
-- parent row; no new table, no new keys).

BEGIN;

ALTER TABLE unified_executions
	ADD COLUMN IF NOT EXISTS timeline jsonb;

COMMIT;
