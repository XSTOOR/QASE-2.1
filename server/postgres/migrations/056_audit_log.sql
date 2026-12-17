-- Qase PostgreSQL migration 056: Append-only audit log
-- (Phase 14 S1, #22766). Security-sensitive operation audit records for
-- the DOM Intelligence Engine (run lifecycle, scenario review, scenario
-- execution, evidence access, config change, security events).
--
-- Additive table; no existing record is modified or deleted by this
-- migration. Records are INSERT-only by convention — the application never
-- issues UPDATE or DELETE against this table.
CREATE TABLE IF NOT EXISTS audit_log (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    user_id         TEXT,
    project_id      TEXT,
    category        TEXT NOT NULL,
    operation       TEXT NOT NULL,
    resource_type   TEXT,
    resource_id     TEXT,
    outcome         TEXT NOT NULL,
    authorization_decision TEXT,
    detail          JSONB NOT NULL DEFAULT '{}'::jsonb,
    organization_id UUID NOT NULL,
    CONSTRAINT audit_log_category_length CHECK (char_length(category) BETWEEN 1 AND 64),
    CONSTRAINT audit_log_operation_length CHECK (char_length(operation) BETWEEN 1 AND 128),
    CONSTRAINT audit_log_outcome_length CHECK (char_length(outcome) BETWEEN 1 AND 32)
);

CREATE INDEX IF NOT EXISTS audit_log_recorded_at_idx ON audit_log (recorded_at DESC);
CREATE INDEX IF NOT EXISTS audit_log_category_idx ON audit_log (category, recorded_at DESC);
CREATE INDEX IF NOT EXISTS audit_log_user_idx ON audit_log (user_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS audit_log_project_idx ON audit_log (project_id, recorded_at DESC);
