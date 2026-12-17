-- Qase PostgreSQL migration 066: Edge DOM Phase Execution track
-- (Prompt 01 / #24339). ADDITIVE-ONLY over the 062 tables: a `track`
-- discriminator column with 'safari' backfill for every pre-existing row,
-- composite primary keys, and track-scoped indexes. Nothing existing is
-- deleted; Safari rows keep their phase numbers, history and state.
--
-- Rationale (docs/edge-dom-phase-controller.md §2/§3): dom_phase_state /
-- dom_phase_locks were project-global by phase_number alone (repo header
-- documented this). The Edge track registers its own 14 phases with the same
-- 1–14 numbers, so the key must become (track, phase_number). Executions
-- keep their globally-unique execution_id UUID as primary key and gain a
-- track column + composite index.
--
-- Migration mechanics (all idempotent where IF EXISTS is not applicable):
--   1. add track columns with DEFAULT 'safari' (existing rows backfill);
--   2. drop the old single-column PKs and recreate composite PKs;
--   3. recreate the FKs against the composite keys;
--   4. add the CHECK for allowed track values and track-scoped indexes.
--
-- dom_phase_locks: rebuild the table (it is a transient lease table — rows
-- are cleared on release and are only observability; the advisory lock is
-- the enforcement), so no data migration concern.

BEGIN;

-- 1. Track columns (additive; existing rows backfill to 'safari').
ALTER TABLE dom_phase_state
	ADD COLUMN IF NOT EXISTS track text NOT NULL DEFAULT 'safari'
		CHECK (track IN ('safari', 'edge'));

ALTER TABLE dom_phase_executions
	ADD COLUMN IF NOT EXISTS track text NOT NULL DEFAULT 'safari'
		CHECK (track IN ('safari', 'edge'));

ALTER TABLE dom_phase_locks
	ADD COLUMN IF NOT EXISTS track text NOT NULL DEFAULT 'safari'
		CHECK (track IN ('safari', 'edge'));

-- 2. Drop every FK that depends on dom_phase_state_pkey BEFORE the PK
-- itself is dropped (PostgreSQL 2BP01 otherwise rejects the drop). The
-- original ordering — PK drop first — could never apply on a 062-created
-- schema; the FKs from 062 (dom_phase_executions, dom_phase_locks) are
-- removed first here, then re-created against the composite key below.
ALTER TABLE dom_phase_executions
	DROP CONSTRAINT IF EXISTS dom_phase_executions_phase_number_fkey;
ALTER TABLE dom_phase_locks
	DROP CONSTRAINT IF EXISTS dom_phase_locks_phase_number_fkey;

-- 3. dom_phase_state: composite PK + track-scoped indexes.
ALTER TABLE dom_phase_state
	DROP CONSTRAINT IF EXISTS dom_phase_state_pkey;
ALTER TABLE dom_phase_state
	ADD CONSTRAINT dom_phase_state_pkey PRIMARY KEY (track, phase_number);

DROP INDEX IF EXISTS dom_phase_state_primary_status_idx;
CREATE INDEX IF NOT EXISTS dom_phase_state_track_status_idx
	ON dom_phase_state (track, primary_status);
CREATE INDEX IF NOT EXISTS dom_phase_state_track_last_updated_idx
	ON dom_phase_state (track, last_updated DESC);

-- 4. dom_phase_executions: composite FK + index.
ALTER TABLE dom_phase_executions
	ADD CONSTRAINT dom_phase_executions_track_phase_fkey
		FOREIGN KEY (track, phase_number)
		REFERENCES dom_phase_state (track, phase_number)
		ON DELETE RESTRICT;

DROP INDEX IF EXISTS dom_phase_executions_phase_idx;
CREATE INDEX IF NOT EXISTS dom_phase_executions_track_phase_idx
	ON dom_phase_executions (track, phase_number, started_at DESC);

-- 5. dom_phase_locks: composite PK (transient lease table — rebuilt keys)
--    + composite FK.
ALTER TABLE dom_phase_locks
	DROP CONSTRAINT IF EXISTS dom_phase_locks_pkey;
ALTER TABLE dom_phase_locks
	ADD CONSTRAINT dom_phase_locks_pkey PRIMARY KEY (track, phase_number);

ALTER TABLE dom_phase_locks
	ADD CONSTRAINT dom_phase_locks_track_phase_fkey
		FOREIGN KEY (track, phase_number)
		REFERENCES dom_phase_state (track, phase_number)
		ON DELETE RESTRICT;

COMMIT;
