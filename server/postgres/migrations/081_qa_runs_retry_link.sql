-- Qase PostgreSQL migration 081 — qa_runs retry link (materializes
-- 053_admin_retry_link, Phase 5 #21587, admin-initiated replay).
--
-- runRepository.js reads/writes qa_runs.retried_from_run_id for
-- admin-initiated retry replays (published in bf5a152), but the column
-- was only documented as a manual `ALTER TABLE` in docs/admin-migrations.md
-- (053_admin_retry_link) and never materialized as a numbered migration —
-- a freshly-migrated postgres deployment lacked the column and every
-- run INSERT/SELECT failed with `column "retried_from_run_id" of
-- relation "qa_runs" does not exist`.
--
-- Same philosophy as matrix_run_id (032): nullable traceability, no FK
-- by design — the origin run may be purged by retention before the
-- retry is inspected. Additive, idempotent.

BEGIN;

ALTER TABLE qa_runs
	ADD COLUMN IF NOT EXISTS retried_from_run_id text;

COMMIT;
