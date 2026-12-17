-- Qase PostgreSQL migration 062: DOM Phase Execution Controller state
-- (Prompt 01 / #23200). Two tables, both additive — nothing existing is
-- modified or deleted.
--
-- dom_phase_state   ONE row per registered implementation phase: the live
--                   registry (three separate sub-statuses — implementation,
--                   integration, testing — so a completed code change is never
--                   treated as a validated phase). Seeded from the catalog
--                   (phaseCatalog.js, seeded VERBATIM from
--                   .drytis/specs/safari-00-roadmap.md) on first read; the seed is
--                   idempotent — existing rows keep their live state.
--
-- dom_phase_executions  Append-only execution history. INSERT-only by
--                   convention: the application never issues UPDATE or DELETE
--                   against historical rows (mirrors audit_log, migration
--                   056). Resume and retry create NEW records; history is
--                   never overwritten.
--
-- Conventions follow migrations 046–058 (tenant-scoped columns, CHECK
-- constraints, bounded jsonb, honest status vocabulary, UNIQUE dedup).

BEGIN;

CREATE TABLE IF NOT EXISTS dom_phase_state (
	phase_number integer PRIMARY KEY,
	phase_id text NOT NULL,
	phase_name text NOT NULL,
	dependencies jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(dependencies) = 'array'),
	implementation_status text NOT NULL DEFAULT 'Not Started'
		CHECK (implementation_status IN ('Not Started', 'In Progress', 'Completed', 'Failed', 'Blocked', 'Requires Revalidation', 'Verified', 'N/A')),
	integration_status text NOT NULL DEFAULT 'Not Started'
		CHECK (integration_status IN ('Not Started', 'In Progress', 'Completed', 'Failed', 'Blocked', 'Requires Revalidation', 'Verified', 'N/A')),
	testing_status text NOT NULL DEFAULT 'Not Started'
		CHECK (testing_status IN ('Not Started', 'In Progress', 'Completed', 'Failed', 'Blocked', 'Requires Revalidation', 'Verified', 'N/A')),
	primary_status text NOT NULL DEFAULT 'Not Started'
		CHECK (primary_status IN ('Not Started', 'In Progress', 'Completed', 'Failed', 'Blocked', 'Requires Revalidation')),
	last_execution_id uuid,
	created_date timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	last_updated timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	completion_date timestamptz,
	files_changed jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(files_changed) = 'array'),
	dependencies_used jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(dependencies_used) = 'array'),
	evidence jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(evidence) = 'array'),
	known_issues jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(known_issues) = 'array'),
	execution_start_time timestamptz,
	execution_end_time timestamptz,
	execution_duration_ms integer
		CHECK (execution_duration_ms IS NULL OR execution_duration_ms >= 0),
	last_execution_attempt timestamptz,
	retry_count integer NOT NULL DEFAULT 0
		CHECK (retry_count >= 0),
	last_error text,
	last_successful_validation timestamptz,
	execution_history jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(execution_history) = 'array'),
	CONSTRAINT dom_phase_state_name_size CHECK (char_length(phase_name) BETWEEN 1 AND 200),
	CONSTRAINT dom_phase_state_id_size CHECK (char_length(phase_id) BETWEEN 1 AND 64)
);

CREATE INDEX IF NOT EXISTS dom_phase_state_primary_status_idx
	ON dom_phase_state (primary_status);
CREATE INDEX IF NOT EXISTS dom_phase_state_last_updated_idx
	ON dom_phase_state (last_updated DESC);

CREATE TABLE IF NOT EXISTS dom_phase_executions (
	execution_id uuid PRIMARY KEY,
	phase_number integer NOT NULL
		REFERENCES dom_phase_state (phase_number) ON DELETE RESTRICT,
	requested_action text NOT NULL
		CHECK (requested_action IN ('execute', 'resume', 'retry', 'cancel', 'validate')),
	status text NOT NULL DEFAULT 'In Progress'
		CHECK (status IN ('Not Started', 'In Progress', 'Completed', 'Failed', 'Blocked', 'Requires Revalidation', 'Cancelled')),
	requested_by text,
	started_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	ended_at timestamptz,
	duration_ms integer
		CHECK (duration_ms IS NULL OR duration_ms >= 0),
	previous_execution_id uuid
		REFERENCES dom_phase_executions (execution_id) ON DELETE RESTRICT,
	resumed_from_step integer,
	steps jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(steps) = 'array'),
	files jsonb NOT NULL DEFAULT '{}'::jsonb
		CHECK (jsonb_typeof(files) = 'object'),
	dependencies jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(dependencies) = 'array'),
	tests jsonb NOT NULL DEFAULT '{}'::jsonb
		CHECK (jsonb_typeof(tests) = 'object'),
	evidence jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(evidence) = 'array'),
	error text,
	report jsonb
		CHECK (report IS NULL OR jsonb_typeof(report) = 'object'),
	outstanding_limitations jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(outstanding_limitations) = 'array'),
	CONSTRAINT dom_phase_executions_action_size CHECK (char_length(requested_action) BETWEEN 1 AND 32),
	CONSTRAINT dom_phase_executions_status_size CHECK (char_length(status) BETWEEN 1 AND 32)
);

CREATE INDEX IF NOT EXISTS dom_phase_executions_phase_idx
	ON dom_phase_executions (phase_number, started_at DESC);
CREATE INDEX IF NOT EXISTS dom_phase_executions_status_idx
	ON dom_phase_executions (status, started_at DESC);

-- dom_phase_locks  Execution-lock leases (durable duplicate prevention,
--                   postgres mode). The pg_try_advisory_lock held on a
--                   pooled connection is the enforcement; this table is the
--                   observable lease (phase + holder + acquired_at) so lock
--                   state is inspectable. Rows are cleared on release.

CREATE TABLE IF NOT EXISTS dom_phase_locks (
	phase_number integer PRIMARY KEY
		REFERENCES dom_phase_state (phase_number) ON DELETE RESTRICT,
	execution_id uuid NOT NULL,
	acquired_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

COMMIT;
