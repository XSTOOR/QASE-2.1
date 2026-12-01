-- Qase PostgreSQL migration 049: Runtime Diagnostics store (DOM Intelligence
-- Engine Phase 9, ticket #22033). Authored only; apply through the normal
-- reviewed deployment migration process before enabling runtime diagnostics
-- persistence in postgres mode. Conventions follow migrations 046/047/048
-- (tenant-scoped, FK qa_runs CASCADE, honest status enum WITH SPACE,
-- UNIQUE dedup).

CREATE TABLE IF NOT EXISTS qa_runtime_diagnostics (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	run_id uuid NOT NULL,
	diagnostic_id text NOT NULL,
	diagnostic_kind text NOT NULL,
	diagnostic_class text,
	severity text NOT NULL DEFAULT 'info',
	informational boolean NOT NULL DEFAULT true,
	page_url text,
	http_status integer,
	diagnostic_status text NOT NULL DEFAULT 'completed',
	resource_type text,
	test_step text,
	text_content text,
	runtime_version text NOT NULL DEFAULT '1.0.0',
	details jsonb NOT NULL DEFAULT '{}'::jsonb,
	observed_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qa_runtime_diagnostics_run_fk
		FOREIGN KEY (organization_id, project_id, run_id)
		REFERENCES qa_runs (organization_id, project_id, id) ON DELETE CASCADE,
	CONSTRAINT qa_runtime_diagnostics_unique
		UNIQUE (organization_id, project_id, run_id, diagnostic_id),
CONSTRAINT qa_runtime_diagnostics_severity_valid CHECK (
	severity IN ('critical', 'high', 'medium', 'low', 'info')
),
CONSTRAINT qa_runtime_diagnostics_record_status_valid CHECK (
	diagnostic_status IN ('completed', 'partially completed', 'failed', 'skipped')
),
CONSTRAINT qa_runtime_diagnostics_informational_valid CHECK (
	informational IN (true, false)
),
	CONSTRAINT qa_runtime_diagnostics_url_size CHECK (
		page_url IS NULL OR char_length(page_url) <= 8192
	),
	CONSTRAINT qa_runtime_diagnostics_text_size CHECK (
		text_content IS NULL OR char_length(text_content) <= 4000
	)
);

CREATE INDEX IF NOT EXISTS qa_runtime_diagnostics_run_order
	ON qa_runtime_diagnostics (organization_id, project_id, run_id, observed_at);

CREATE INDEX IF NOT EXISTS qa_runtime_diagnostics_class
	ON qa_runtime_diagnostics (organization_id, project_id, run_id, diagnostic_kind);
