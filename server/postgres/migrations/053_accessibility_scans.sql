-- Qase PostgreSQL migration 053: Accessibility Analysis Engine (Phase 07.B).
-- Authored only; apply through the normal reviewed deployment migration
-- process before enabling accessibility persistence in postgres mode.
-- Conventions follow migrations 046-048 (tenant-scoped, FK qa_runs CASCADE,
-- honest status enum WITH SPACES, UNIQUE dedup fingerprint).

CREATE TABLE IF NOT EXISTS qa_accessibility_scans (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	run_id uuid NOT NULL,
	scan_id text NOT NULL,
	page_url text NOT NULL,
	test_step text,
	scan_status text NOT NULL,
	axe_version text,
	rule_tags jsonb NOT NULL DEFAULT '[]'::jsonb,
	browser_engine text,
	counts jsonb NOT NULL DEFAULT '{}'::jsonb,
	comparison jsonb NOT NULL DEFAULT '{}'::jsonb,
	reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
	duration_ms integer NOT NULL DEFAULT 0,
	scanned_at timestamptz NOT NULL,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qa_accessibility_scans_run_fk
		FOREIGN KEY (organization_id, project_id, run_id)
		REFERENCES qa_runs (organization_id, project_id, id) ON DELETE CASCADE,
	CONSTRAINT qa_accessibility_scans_unique
		UNIQUE (organization_id, project_id, run_id, scan_id),
	CONSTRAINT qa_accessibility_scans_status_valid CHECK (
		scan_status IN ('completed', 'partially completed', 'failed', 'skipped')
	),
	CONSTRAINT qa_accessibility_scans_url_size CHECK (char_length(page_url) <= 8192),
	CONSTRAINT qa_accessibility_scans_duration_nonneg CHECK (duration_ms >= 0)
);

CREATE INDEX IF NOT EXISTS qa_accessibility_scans_run_order
	ON qa_accessibility_scans (organization_id, project_id, run_id, scanned_at);

CREATE INDEX IF NOT EXISTS qa_accessibility_scans_status
	ON qa_accessibility_scans (organization_id, project_id, run_id, scan_status);

CREATE TABLE IF NOT EXISTS qa_accessibility_findings (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	run_id uuid NOT NULL,
	scan_id text NOT NULL,
	finding_id text NOT NULL,
	rule text NOT NULL,
	classification text NOT NULL,
	severity text NOT NULL,
	severity_reason text,
	wcag jsonb NOT NULL DEFAULT '[]'::jsonb,
	detection_sources jsonb NOT NULL DEFAULT '[]'::jsonb,
	element_fingerprint text,
	dedupe_fingerprint text NOT NULL,
	selector text,
	html_tag text,
	accessible_role text,
	accessible_name text,
	dom_attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
	evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
	remediation text,
	artifact_id text,
	comparison_status text NOT NULL DEFAULT 'present',
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qa_accessibility_findings_scan_fk
		FOREIGN KEY (organization_id, project_id, run_id, scan_id)
		REFERENCES qa_accessibility_scans (organization_id, project_id, run_id, scan_id) ON DELETE CASCADE,
	CONSTRAINT qa_accessibility_findings_unique
		UNIQUE (organization_id, project_id, run_id, scan_id, finding_id),
	CONSTRAINT qa_accessibility_findings_classification_valid CHECK (
		classification IN ('verified_violation', 'potential_violation', 'best_practice', 'informational', 'inconclusive')
	),
	CONSTRAINT qa_accessibility_findings_severity_valid CHECK (
		severity IN ('critical', 'high', 'medium', 'low')
	),
	CONSTRAINT qa_accessibility_findings_comparison_valid CHECK (
		comparison_status IN ('present', 'resolved', 'reappeared', 'first seen')
	)
);

CREATE INDEX IF NOT EXISTS qa_accessibility_findings_scan_order
	ON qa_accessibility_findings (organization_id, project_id, run_id, scan_id, created_at);

CREATE INDEX IF NOT EXISTS qa_accessibility_findings_dedupe
	ON qa_accessibility_findings (organization_id, project_id, dedupe_fingerprint);
