-- Qase PostgreSQL migration 084 (Prompt A · O5, ticket #24974): Edge DOM
-- central-orchestration persistence. Two additive tables — nothing existing
-- is modified or deleted (non-destructive, per Phase 13 ground rules).
--
-- edge_orchestrations        ONE row per orchestrated Edge execution started
--                             through the O3 controller. The row is created
--                             when the execution starts and UPDATEd as it
--                             progresses; overallState uses the coarse
--                             terminal vocabulary so the CHECK stays small,
--                             while the per-module fine-grained 14-value
--                             status vocabulary (O2 contracts) lives inside
--                             the module_states jsonb (documented here, no
--                             per-module table churn).
--
-- edge_orchestration_events  Append-only progress events (state transitions,
--                             module starts/finishes, blocking, cancellation).
--                             INSERT-only by convention (mirrors
--                             dom_phase_executions, migration 062); the
--                             application never UPDATEs or DELETEs history.
--
-- No tenant columns: like dom_phase_state (062), this is project-global
-- tooling state; role gates (owner/admin/developer act; viewer reads)
-- authorize access at the API layer, not in RLS.

BEGIN;

CREATE TABLE IF NOT EXISTS edge_orchestrations (
	execution_id text PRIMARY KEY,
	run_id text NOT NULL,
	project_id text,
	requested_by text,
	browser text NOT NULL DEFAULT 'edge'
		CHECK (browser = 'edge'),
	edge_version text,
	mode text NOT NULL DEFAULT 'hybrid'
		CHECK (mode IN ('sequential', 'parallel', 'hybrid', 'selective', 'conditional')),
	selected_modules jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(selected_modules) = 'array'),
	plan jsonb
		CHECK (plan IS NULL OR jsonb_typeof(plan) = 'object'),
	module_states jsonb NOT NULL DEFAULT '{}'::jsonb
		CHECK (jsonb_typeof(module_states) = 'object'),
	overall_state text NOT NULL DEFAULT 'created'
		CHECK (overall_state IN (
			'created', 'validating', 'initializing-browser', 'planning-execution',
			'running-modules', 'processing-findings', 'collecting-evidence',
			'consolidating-results', 'generating-report',
			'completed', 'partially-completed', 'failed', 'cancelled')),
	started_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	ended_at timestamptz,
	duration_ms integer
		CHECK (duration_ms IS NULL OR duration_ms >= 0),
	report_available boolean NOT NULL DEFAULT false,
	issues jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(issues) = 'array'),
	interrupted_note text,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT edge_orchestrations_run_size CHECK (char_length(run_id) BETWEEN 1 AND 128),
	CONSTRAINT edge_orchestrations_requested_by_size CHECK (requested_by IS NULL OR char_length(requested_by) BETWEEN 1 AND 128)
);

CREATE INDEX IF NOT EXISTS edge_orchestrations_run_idx
	ON edge_orchestrations (run_id, started_at DESC);
CREATE INDEX IF NOT EXISTS edge_orchestrations_state_idx
	ON edge_orchestrations (overall_state, started_at DESC);

CREATE TABLE IF NOT EXISTS edge_orchestration_events (
	id bigserial PRIMARY KEY,
	execution_id text NOT NULL
		REFERENCES edge_orchestrations (execution_id) ON DELETE CASCADE,
	module_id text,
	state text NOT NULL,
	detail jsonb,
	at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT edge_orchestration_events_state_size CHECK (char_length(state) BETWEEN 1 AND 64),
	CONSTRAINT edge_orchestration_events_module_size CHECK (module_id IS NULL OR char_length(module_id) BETWEEN 1 AND 32)
);

CREATE INDEX IF NOT EXISTS edge_orchestration_events_execution_idx
	ON edge_orchestration_events (execution_id, at DESC);
CREATE INDEX IF NOT EXISTS edge_orchestration_events_at_idx
	ON edge_orchestration_events (at DESC);

COMMIT;
