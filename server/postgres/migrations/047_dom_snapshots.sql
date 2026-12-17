-- Qase PostgreSQL migration 047: DOM Snapshot & Change Detection Engine.
-- Authored only; apply through the normal reviewed deployment migration
-- process before enabling DOM snapshot persistence in postgres mode.
-- Conventions follow migration 046 (tenant-scoped, FK qa_runs CASCADE,
-- honest status enum WITH SPACE, UNIQUE dedup).

CREATE TABLE IF NOT EXISTS qa_dom_snapshots (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	run_id uuid NOT NULL,
	snapshot_id text NOT NULL,
	sequence_number integer NOT NULL,
	page_url text NOT NULL,
	test_step text,
	snapshot_status text NOT NULL,
	snapshot_version text NOT NULL DEFAULT '1.0.0',
	content_hash text,
	byte_size integer NOT NULL DEFAULT 0,
	compressed boolean NOT NULL DEFAULT false,
	payload jsonb NOT NULL,
	reason text,
	captured_at timestamptz NOT NULL,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qa_dom_snapshots_run_fk
		FOREIGN KEY (organization_id, project_id, run_id)
		REFERENCES qa_runs (organization_id, project_id, id) ON DELETE CASCADE,
	CONSTRAINT qa_dom_snapshots_unique
		UNIQUE (organization_id, project_id, run_id, snapshot_id),
	CONSTRAINT qa_dom_snapshots_status_valid CHECK (
		snapshot_status IN ('completed', 'partially completed', 'failed', 'skipped')
	),
	CONSTRAINT qa_dom_snapshots_sequence_nonneg CHECK (sequence_number >= 0),
	CONSTRAINT qa_dom_snapshots_url_size CHECK (char_length(page_url) <= 8192)
);

CREATE INDEX IF NOT EXISTS qa_dom_snapshots_run_order
	ON qa_dom_snapshots (organization_id, project_id, run_id, sequence_number);

CREATE INDEX IF NOT EXISTS qa_dom_snapshots_status
	ON qa_dom_snapshots (organization_id, project_id, run_id, snapshot_status);

CREATE TABLE IF NOT EXISTS qa_dom_snapshot_diffs (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	run_id uuid NOT NULL,
	previous_snapshot_id text NOT NULL,
	current_snapshot_id text NOT NULL,
	page_url text NOT NULL,
	test_step text,
	comparison_status text NOT NULL,
	diff_report_version text NOT NULL DEFAULT '1.0.0',
	change_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
	classification_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
	report jsonb NOT NULL,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qa_dom_snapshot_diffs_run_fk
		FOREIGN KEY (organization_id, project_id, run_id)
		REFERENCES qa_runs (organization_id, project_id, id) ON DELETE CASCADE,
	CONSTRAINT qa_dom_snapshot_diffs_pair_unique
		UNIQUE (organization_id, project_id, run_id, previous_snapshot_id, current_snapshot_id),
	CONSTRAINT qa_dom_snapshot_diffs_status_valid CHECK (
		comparison_status IN ('completed', 'partially completed', 'failed', 'skipped')
	)
);

CREATE INDEX IF NOT EXISTS qa_dom_snapshot_diffs_run_order
	ON qa_dom_snapshot_diffs (organization_id, project_id, run_id, created_at);
