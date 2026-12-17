-- Qase PostgreSQL migration 079 — Versioned AI test plan store (DAE Part 17, #24689).
--
-- The QA engine's plan (scenarios + journeys + revision history,
-- server/qa/planner.js) used to be ephemeral per-run state inside the
-- hybrid checkpoint (qa_runs.hybrid_qa, trimmed for its 4MB budget).
-- This promotes every saved plan snapshot into a durable, versioned
-- artifact — same immutability contract as qa_recordings (migration 076):
-- a row is NEVER updated or deleted by the application; a new snapshot
-- under the same (project, site, run) becomes the next version. Version
-- allocation happens inside the INSERT so concurrent saves can never
-- reuse a version number.
--
-- Tenant scoping follows the core convention (001/002/053/073/075/076/077/078):
-- (organization_id uuid, project_id uuid) + composite FK to projects.

BEGIN;

CREATE TABLE IF NOT EXISTS qa_plan_versions (
	id BIGSERIAL PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	site_origin TEXT NOT NULL CHECK (char_length(site_origin) BETWEEN 1 AND 300),
	-- the QA hybrid run whose plan this snapshot belongs to
	source_run_id TEXT NOT NULL CHECK (char_length(source_run_id) BETWEEN 1 AND 80),
	run_mode TEXT NOT NULL DEFAULT 'qa'
		CHECK (run_mode IN ('qa', 'sqa', 'founder')),
	version INT NOT NULL CHECK (version >= 1),
	-- plan.revisions.length at snapshot time (the engine's own revision counter)
	revision INT NOT NULL CHECK (revision >= 0),
	-- the revisePlan trigger that produced this snapshot ('Initial plan…')
	trigger TEXT,
	scenario_count INT NOT NULL CHECK (scenario_count >= 0),
	-- immutable plan snapshot: { scenarios: [...], revisions: [...], createdAt }
	plan JSONB NOT NULL
		CHECK (jsonb_typeof(plan) = 'object'),
	plan_summary JSONB NOT NULL DEFAULT '{}'::jsonb
		CHECK (jsonb_typeof(plan_summary) = 'object'),
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT qa_plan_versions_tenant_fk
		FOREIGN KEY (organization_id, project_id)
		REFERENCES projects (organization_id, id) ON DELETE CASCADE
);

-- One version stream per (project, site, run).
CREATE UNIQUE INDEX IF NOT EXISTS qa_plan_versions_version_unique
	ON qa_plan_versions (organization_id, project_id, site_origin, source_run_id, version);

-- Newest-first listing per site.
CREATE INDEX IF NOT EXISTS qa_plan_versions_site_idx
	ON qa_plan_versions (organization_id, project_id, site_origin, created_at DESC);

COMMIT;
