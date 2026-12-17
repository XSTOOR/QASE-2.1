-- Qase PostgreSQL migration 059: DOM execution analytics summary (Phase 13.4; renumbered from 057 after the DOM module selection migration took 057).
-- Authored during Phase 13; renumbered from 054 to 057 because the dynamic-
-- engine line landed 054/055 (dynamic context + taxonomy) and 056 (audit log)
-- on DEV first — migration numbers are global.
-- One summary row per run (tenant + project + run scoped) recording per-module
-- outcome counts, check counts and finding counts, written by
-- runRepository.persistDomAnalyticsSummary after the run's report is built.
-- Conventions follow migrations 046-053 (tenant-scoped, FK qa_runs CASCADE,
-- honest status vocabulary, UNIQUE dedup, no payloads — only bounded counts).

CREATE TABLE IF NOT EXISTS qa_dom_analytics (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	run_id uuid NOT NULL,
	module_id text NOT NULL,
	dom_status text NOT NULL DEFAULT 'not run',
	module_outcome text,
	checks_total integer,
	checks_passed integer,
	checks_failed integer,
	checks_skipped integer,
	checks_blocked integer,
	findings_count integer NOT NULL DEFAULT 0,
	evidence_count integer NOT NULL DEFAULT 0,
	errors_count integer NOT NULL DEFAULT 0,
	duration_ms integer NOT NULL DEFAULT 0,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qa_dom_analytics_run_fk
		FOREIGN KEY (organization_id, project_id, run_id)
		REFERENCES qa_runs (organization_id, project_id, id) ON DELETE CASCADE,
	CONSTRAINT qa_dom_analytics_unique UNIQUE (organization_id, project_id, run_id, module_id),
	CONSTRAINT qa_dom_analytics_module_size CHECK (char_length(module_id) <= 64),
	CONSTRAINT qa_dom_analytics_status_valid CHECK (
		dom_status IN ('not run', 'started', 'completed', 'partially completed', 'failed', 'skipped', 'cancelled')
	),
	CONSTRAINT qa_dom_analytics_counts_nonneg CHECK (
		checks_total IS NULL OR checks_total >= 0
	),
	CONSTRAINT qa_dom_analytics_findings_nonneg CHECK (
		findings_count >= 0 AND evidence_count >= 0 AND errors_count >= 0
	),
	CONSTRAINT qa_dom_analytics_duration_nonneg CHECK (duration_ms >= 0)
);

CREATE INDEX IF NOT EXISTS qa_dom_analytics_run_order
	ON qa_dom_analytics (organization_id, project_id, run_id, created_at);

CREATE INDEX IF NOT EXISTS qa_dom_analytics_module
	ON qa_dom_analytics (organization_id, project_id, module_id, created_at);

CREATE INDEX IF NOT EXISTS qa_dom_analytics_status
	ON qa_dom_analytics (organization_id, project_id, dom_status);
