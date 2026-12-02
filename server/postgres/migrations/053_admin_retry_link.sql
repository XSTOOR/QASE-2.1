-- Qase PostgreSQL migration 053: admin control plane Phase 5 — retry linkage.
-- Adds qa_runs.retried_from_run_id so an administrator-initiated retry can be
-- linked to the run it replays. Nullable, plain text (the origin run may
-- belong to any owner and can be retention-purged without breaking FKs —
-- traceability only, no cascade, same philosophy as matrix_run_id).

ALTER TABLE qa_runs
	ADD COLUMN IF NOT EXISTS retried_from_run_id text;

COMMENT ON COLUMN qa_runs.retried_from_run_id IS 'Origin run of an admin-initiated retry replay (traceability only; the origin may be purged).';
