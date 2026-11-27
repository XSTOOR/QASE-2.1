-- Qase PostgreSQL migration 048: Dynamic DOM, SPA and Animation Testing Engine.
-- Authored only; apply through the normal reviewed deployment migration
-- process before enabling dynamic event persistence in postgres mode.
-- Conventions follow migrations 046/047 (tenant-scoped, FK qa_runs CASCADE,
-- honest status enum WITH SPACE, UNIQUE dedup).

CREATE TABLE IF NOT EXISTS qa_dynamic_events (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	run_id uuid NOT NULL,
	event_id text NOT NULL,
	sequence_number integer NOT NULL,
	page_url text NOT NULL,
	test_step text,
	dynamic_class text NOT NULL,
	severity text,
	priority text,
	source text NOT NULL,
	event_status text NOT NULL,
	dynamic_version text NOT NULL DEFAULT '1.0.0',
	snapshot_ref text,
	evidence_ref text,
	animation_id text,
	animation_type text,
	animation_state text,
	element_fingerprint text,
	noise_rules_applied jsonb NOT NULL DEFAULT '[]'::jsonb,
	details jsonb NOT NULL DEFAULT '{}'::jsonb,
	reason text,
	observed_at timestamptz NOT NULL,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qa_dynamic_events_run_fk
		FOREIGN KEY (organization_id, project_id, run_id)
		REFERENCES qa_runs (organization_id, project_id, id) ON DELETE CASCADE,
	CONSTRAINT qa_dynamic_events_unique
		UNIQUE (organization_id, project_id, run_id, event_id),
	CONSTRAINT qa_dynamic_events_status_valid CHECK (
		event_status IN ('completed', 'partially completed', 'failed', 'skipped')
	),
	CONSTRAINT qa_dynamic_events_class_valid CHECK (
		dynamic_class IN (
			'Expected Dynamic Change',
			'Unexpected DOM Change',
			'Animation Defect',
			'Rendering Defect',
			'Performance Observation',
			'Informational',
			'Inconclusive'
		)
	),
	CONSTRAINT qa_dynamic_events_sequence_nonneg CHECK (sequence_number >= 0),
	CONSTRAINT qa_dynamic_events_url_size CHECK (char_length(page_url) <= 8192)
);

CREATE INDEX IF NOT EXISTS qa_dynamic_events_run_order
	ON qa_dynamic_events (organization_id, project_id, run_id, sequence_number);

CREATE INDEX IF NOT EXISTS qa_dynamic_events_class
	ON qa_dynamic_events (organization_id, project_id, run_id, dynamic_class);

CREATE INDEX IF NOT EXISTS qa_dynamic_events_severity
	ON qa_dynamic_events (organization_id, project_id, run_id, severity);
