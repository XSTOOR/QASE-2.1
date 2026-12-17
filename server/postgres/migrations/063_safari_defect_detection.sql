-- Qase PostgreSQL migration 063 (Phase 12 Safari · #23506): Safari DOM
-- defect detection review entities. All tables are NEW and namespaced
-- safari_* — zero changes to existing tables, zero backfills, fully
-- non-destructive. Every column nullable where absence is legitimate
-- ("not recorded"), never zero-filled.
--
-- Entities (Phase 12 prompt §suggested DB entities):
--   safari_defect_reviews       the 8-state ladder records: one row per
--                               finding review state transition, append-only
--                               history, reviewer identity, transition
--                               reasons.
--   safari_defect_jobs          orchestrated defect-detection jobs: lifecycle
--                               (pending/running/completed/failed/cancelled/
--                               skipped), counts, honest skip reasons.
--   safari_defect_evidence      evidence manifest entries per finding:
--                               artifacts (screenshots), dom refs, technical
--                               and metadata blocks, capture statuses.
--   safari_defect_correlations  workflow correlation records: anchor
--                               finding, member ids, corroborating classes.
--   safari_defect_reports       the 24-field bug report snapshot at review
--                               time — what the reviewer approved, frozen.
--
-- The 8-state ladder is additive: it NEVER overlaps the existing QA finding
-- status (open/in_progress/fixed/wont_fix) or review (unreviewed/
-- confirmed/rejected) ladders. Bug creation only happens through the
-- EXISTING findingReview confirm path (Option A) — this migration stores
-- the Safari review layer only, and 'reported_in_qase' is written only
-- after a human confirms through that path.

BEGIN;

CREATE TABLE IF NOT EXISTS safari_defect_reviews (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	run_id text NOT NULL,
	finding_id text NOT NULL,
	org bigint,
	project bigint,
	-- The 8-state Safari defect ladder (additive field, frozen).
	safari_defect_status text NOT NULL
		CHECK (safari_defect_status IN (
			'detected', 'pending_review', 'needs_investigation',
			'confirmed', 'rejected_not_a_defect', 'duplicate',
			'approved_for_reporting', 'reported_in_qase'
		)),
	outcome text
		CHECK (outcome IS NULL OR outcome IN (
			'application_defect', 'browser_environment_issue',
			'test_automation_failure', 'inspection_limitation',
			'expected_behavior', 'insufficient_evidence'
		)),
	reviewer_user_id bigint,
	reviewer_role text,
	-- Append-only transition history (JSON array; one entry per transition).
	history jsonb NOT NULL DEFAULT '[]'::jsonb,
	reason text,
	needs_manual_review boolean NOT NULL DEFAULT false,
	linked_bug_number text,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (run_id, finding_id)
);

CREATE INDEX IF NOT EXISTS safari_defect_reviews_status_idx
	ON safari_defect_reviews (safari_defect_status);

CREATE TABLE IF NOT EXISTS safari_defect_jobs (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	run_id text NOT NULL,
	org bigint,
	project bigint,
	status text NOT NULL DEFAULT 'pending'
		CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled', 'skipped')),
	engine text,
	job_id text,
	counts jsonb NOT NULL DEFAULT '[]'::jsonb,
	skip_reason text,
	summary jsonb,
	created_at timestamptz NOT NULL DEFAULT now(),
	finished_at timestamptz
);

CREATE INDEX IF NOT EXISTS safari_defect_jobs_run_idx
	ON safari_defect_jobs (run_id, status);

CREATE TABLE IF NOT EXISTS safari_defect_evidence (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	run_id text NOT NULL,
	finding_id text NOT NULL,
	kind text NOT NULL
		CHECK (kind IN ('screenshot', 'safari-screenshot', 'dom', 'runtime-network', 'interaction', 'technical', 'metadata')),
	status text NOT NULL
		CHECK (status IN ('captured', 'absent', 'failed', 'skipped', 'available')),
	artifact_id text,
	entry jsonb NOT NULL DEFAULT '{}'::jsonb,
	captured_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS safari_defect_evidence_finding_idx
	ON safari_defect_evidence (run_id, finding_id);

CREATE TABLE IF NOT EXISTS safari_defect_correlations (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	run_id text NOT NULL,
	workflow_id text NOT NULL,
	workflow_name text NOT NULL,
	anchor_finding_id text NOT NULL,
	member_finding_ids text[] NOT NULL DEFAULT '{}',
	corroborating_classes text[] NOT NULL DEFAULT '{}',
	reason text,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS safari_defect_correlations_run_idx
	ON safari_defect_correlations (run_id, workflow_id);

CREATE TABLE IF NOT EXISTS safari_defect_reports (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	run_id text NOT NULL,
	finding_id text NOT NULL,
	-- The frozen 24-field report snapshot the reviewer saw.
	fields jsonb NOT NULL,
	priority text
		CHECK (priority IS NULL OR priority IN ('P0', 'P1', 'P2', 'P3')),
	ai_advisory jsonb,
	approved_by bigint,
	approved_at timestamptz,
	linked_bug_number text,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS safari_defect_reports_finding_idx
	ON safari_defect_reports (run_id, finding_id);

COMMIT;
