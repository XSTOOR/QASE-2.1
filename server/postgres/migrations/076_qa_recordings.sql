-- Qase PostgreSQL migration 076 — Recording store (DAE F7, #24626).
--
-- Versioned interaction recordings for intelligent replay. A recording is
-- NEVER overwritten: a new capture under the same (project, site, label)
-- becomes a new version row; earlier versions stay for history, diffing and
-- rollback. Steps store url/action/selector/synthetic inputs/expected
-- outcome, plus the element fingerprint captured at record time
-- (server/dom/snapshot.js fingerprinting convention). Replay verdicts:
-- valid / minor / major; minor repairs only the affected steps (recorded
-- with a reason); major requires approval and stores a NEW version.
--
-- Tenant scoping follows the core convention (001/002/053/073/075):
-- (organization_id uuid, project_id uuid) + composite FK to projects.

BEGIN;

CREATE TABLE IF NOT EXISTS qa_recordings (
	id BIGSERIAL PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	site_origin TEXT NOT NULL,
	label TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 200),
	version INT NOT NULL CHECK (version >= 1),
	-- immutable capture snapshot (steps carry fingerprints/selectors)
	steps JSONB NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(steps) = 'array'),
	engine TEXT,
	device TEXT,
	test_plan_version TEXT,
	evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
	source_run_id TEXT,
	last_execution_id BIGINT,
	status TEXT NOT NULL DEFAULT 'not_started'
		CHECK (status IN ('not_started','in_progress','passed','failed',
			'blocked','skipped','inconclusive','requires_revalidation')),
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT qa_recordings_tenant_fk
		FOREIGN KEY (organization_id, project_id)
		REFERENCES projects (organization_id, id) ON DELETE CASCADE
);

-- One version stream per (project, site, label).
CREATE UNIQUE INDEX IF NOT EXISTS qa_recordings_version_unique
	ON qa_recordings (organization_id, project_id, site_origin, label, version);

-- Replay executions: one row per replay attempt against a recording version.
CREATE TABLE IF NOT EXISTS qa_recording_executions (
	id BIGSERIAL PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	recording_id BIGINT NOT NULL
		REFERENCES qa_recordings (id) ON DELETE CASCADE,
	verdict TEXT NOT NULL CHECK (verdict IN ('valid','minor','major')),
	-- minor: per-step repairs (selector + reason); never silent
	step_repairs JSONB NOT NULL DEFAULT '[]'::jsonb,
	status TEXT NOT NULL DEFAULT 'in_progress'
		CHECK (status IN ('not_started','in_progress','passed','failed',
			'blocked','skipped','inconclusive','requires_revalidation')),
	evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
	approval_requested BOOLEAN NOT NULL DEFAULT FALSE,
	detail TEXT,
	started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS qa_recording_executions_recording_idx
	ON qa_recording_executions (organization_id, project_id, recording_id, started_at DESC);

COMMIT;
