-- Qase PostgreSQL migration 073 — Cross-Page UI Consistency component
-- baselines (UIC-10, #24552): per-project versioned baseline records for
-- component style fingerprints. Approval workflow: versions are 'pending'
-- (never auto-approved), 'approved' (explicit user action only — new styles
-- never auto-overwrite an approved baseline), 'rejected', or 'superseded'
-- (a later version was approved; kept for rollback + change history).
-- Rollback: approving an older version supersedes the current one and
-- restores it as the active comparison target — history is never rewritten.
--
-- Snapshot JSONB carries the captured component groups' styles (values only,
-- no user data; component text content is never persisted — fingerprints
-- encode identity, not content).
--
-- Tenant scoping follows the core convention (001/002/053):
-- (organization_id uuid, project_id uuid) + composite FK to projects.
-- UNIQUE over COALESCE-normalized device_class/engine is implemented as
-- UNIQUE INDEXES (table-level UNIQUE constraints cannot contain expressions
-- in PostgreSQL).

BEGIN;

CREATE TABLE IF NOT EXISTS uic_baselines (
	id BIGSERIAL PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	component_key TEXT NOT NULL,
	category TEXT,
	device_class TEXT,
	engine TEXT,
	version INTEGER NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending'
		CHECK (status IN ('pending', 'approved', 'rejected', 'superseded')),
	snapshot jsonb NOT NULL
		CHECK (jsonb_typeof(snapshot) = 'object'),
	captured_from_url TEXT,
	artifact_id TEXT,
	decision_reason TEXT,
	created_by TEXT NOT NULL DEFAULT 'system',
	approved_by TEXT,
	approved_at TIMESTAMPTZ,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT uic_baselines_tenant_fk
		FOREIGN KEY (organization_id, project_id)
		REFERENCES projects (organization_id, id) ON DELETE CASCADE,
	CONSTRAINT uic_baselines_version_positive CHECK (version > 0),
	CONSTRAINT uic_baselines_decision_reason_bounded
		CHECK (decision_reason IS NULL OR char_length(decision_reason) <= 2000)
);

-- Unique per (tenant, component, device class, engine, version): expression
-- normalization (COALESCE for NULL device_class/engine) requires an index.
CREATE UNIQUE INDEX IF NOT EXISTS uic_baselines_version_unique
	ON uic_baselines (organization_id, project_id, component_key,
		COALESCE(device_class, 'default'), COALESCE(engine, 'default'), version);

-- Active baseline lookup: partial unique index — at most ONE approved
-- version per (tenant, component, device class, engine).
CREATE UNIQUE INDEX IF NOT EXISTS uic_baselines_active_unique
	ON uic_baselines (organization_id, project_id, component_key,
		COALESCE(device_class, 'default'), COALESCE(engine, 'default'))
	WHERE status = 'approved';

CREATE INDEX IF NOT EXISTS uic_baselines_history_idx
	ON uic_baselines (organization_id, project_id, component_key,
		COALESCE(device_class, 'default'), COALESCE(engine, 'default'), version DESC);

COMMIT;
