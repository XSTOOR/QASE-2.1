-- Qase PostgreSQL migration 078 — Unified executions (DAE F11, #24688).
--
-- One PARENT execution orchestrating the three existing engines (QA,
-- SQA compliance, Founder) as CHILD runs, plus multi-site support (F12:
-- per-site child executions, separate evidence — no data mixing).
--
-- The parent is a COORDINATION record only: every child is a regular
-- run in the existing runs store (qa_runs / matrix children pattern),
-- referenced by child run id. The parent never replaces a child's own
-- report — each stays separately accessible; the parent adds a
-- consolidated report reference (F3 schema-validated JSON).
--
-- Status follows the standardized 8-status vocabulary (executionStatus.js):
--   pending, running, passed, failed, blocked, cancelled, skipped, error.
--
-- Tenant scoping follows the core convention (001/002/053/073/075/077):
-- (organization_id uuid, project_id uuid) + composite FK to projects.

BEGIN;

CREATE TABLE IF NOT EXISTS unified_executions (
	id TEXT PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	created_by TEXT,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	-- 8-ladder status
	status TEXT NOT NULL DEFAULT 'pending'
		CHECK (status IN ('pending','running','passed','failed','blocked','cancelled','skipped','error')),
	-- requested modes (subset of qa,sqa,founder)
	modes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
	-- per-target-site child groups (F12): [{ siteOrigin, status, children:[{mode,runId,status}] }]
	targets jsonb NOT NULL DEFAULT '[]'::jsonb,
	-- child run references: [{ mode, runId, siteOrigin, status, startedAt, endedAt }]
	children jsonb NOT NULL DEFAULT '[]'::jsonb,
	-- launch options snapshot (browsers, devices, viewports, compliance
	-- frameworks, custom instructions, recording ids) — JSON, never secrets
	options jsonb NOT NULL DEFAULT '{}'::jsonb,
	-- consolidated report reference (F3-validated report.json path or payload)
	consolidated_report jsonb,
	-- measured duration accounting (honest actual-vs-target)
	duration_ms BIGINT,
	CONSTRAINT unified_executions_project_fk FOREIGN KEY (organization_id, project_id)
		REFERENCES projects (organization_id, id)
);

CREATE INDEX IF NOT EXISTS unified_executions_tenant_idx
	ON unified_executions (organization_id, project_id, created_at DESC);

COMMIT;
