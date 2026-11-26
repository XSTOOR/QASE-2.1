-- Qase PostgreSQL migration 047: admin audit ledger and approval requests.
--
-- The audit ledger is APPEND-ONLY by construction:
--   * no application code path ever UPDATEs or DELETEs rows;
--   * a BEFORE UPDATE OR DELETE trigger exists purely as a guard — it raises
--     an exception, so even a future bug cannot silently rewrite history.
-- This mirrors the local-mode JSONL ledger (server/admin/auditLog.js) whose
-- only write primitive is append().
--
-- Platform-level (no tenant RLS): audit records are written by the admin
-- plane itself. Records never contain secret material (redaction happens
-- in server/admin/auditRedaction.js before append).

CREATE TABLE qase_admin_audit_events (
	id uuid PRIMARY KEY,
	occurred_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	action text NOT NULL,
	action_type text NOT NULL DEFAULT 'admin',
	outcome text NOT NULL,
	severity text NOT NULL,
	actor_admin_id uuid,
	actor_role text,
	actor_email text,
	target_type text,
	target_id text,
	request_id text,
	metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
	CONSTRAINT qase_admin_audit_events_action_shape CHECK (char_length(action) <= 128 AND action ~ '^[a-z0-9_.]+$'),
	CONSTRAINT qase_admin_audit_events_action_type_allowed CHECK (action_type IN ('admin', 'security', 'governance')),
	CONSTRAINT qase_admin_audit_events_outcome_allowed CHECK (outcome IN ('success', 'failed', 'denied')),
	CONSTRAINT qase_admin_audit_events_severity_allowed CHECK (severity IN ('info', 'warning', 'critical')),
	CONSTRAINT qase_admin_audit_events_target_shape CHECK (
		(target_type IS NULL AND target_id IS NULL)
		OR (target_type IS NOT NULL AND target_id IS NOT NULL)
	),
	CONSTRAINT qase_admin_audit_events_request_id_shape CHECK (request_id IS NULL OR char_length(request_id) <= 64),
	CONSTRAINT qase_admin_audit_events_actor_shape CHECK (
		(actor_admin_id IS NULL AND actor_role IS NULL)
		OR (actor_admin_id IS NOT NULL AND actor_role IS NOT NULL)
	),
	CONSTRAINT qase_admin_audit_events_actor_email_shape CHECK (actor_email IS NULL OR char_length(actor_email) <= 254),
	CONSTRAINT qase_admin_audit_events_metadata_shape CHECK (
		jsonb_typeof(metadata) = 'object'
		AND pg_column_size(metadata) <= 65536
	)
);

CREATE INDEX qase_admin_audit_events_occurred_idx ON qase_admin_audit_events (occurred_at DESC);
CREATE INDEX qase_admin_audit_events_action_idx ON qase_admin_audit_events (action, occurred_at DESC);
CREATE INDEX qase_admin_audit_events_actor_idx ON qase_admin_audit_events (actor_admin_id, occurred_at DESC) WHERE actor_admin_id IS NOT NULL;
CREATE INDEX qase_admin_audit_events_severity_idx ON qase_admin_audit_events (severity, occurred_at DESC);
CREATE INDEX qase_admin_audit_events_target_idx ON qase_admin_audit_events (target_type, target_id) WHERE target_id IS NOT NULL;
CREATE INDEX qase_admin_audit_events_request_idx ON qase_admin_audit_events (request_id) WHERE request_id IS NOT NULL;

COMMENT ON TABLE qase_admin_audit_events IS 'Append-only admin audit ledger. UPDATE/DELETE are blocked by trigger guard; secrets are redacted before insert.';

-- The guard trigger: refuses any UPDATE or DELETE on the ledger.

CREATE OR REPLACE FUNCTION qase_admin_audit_events_guard() RETURNS trigger AS $$
BEGIN
	RAISE EXCEPTION 'qase_admin_audit_events is append-only (attempted %)', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER qase_admin_audit_events_append_only_guard
	BEFORE UPDATE OR DELETE ON qase_admin_audit_events
	FOR EACH ROW
	EXECUTE FUNCTION qase_admin_audit_events_guard();

-- Privileged-operation approval requests. Lifecycle is forward-only:
-- pending -> approved | denied | expired | executed. Transition enforcement
-- lives in server/admin/approvals.js; this schema records the decision and
-- executor identity so approvals cannot be replayed (reviewer WARN from
-- Phase 2: executor identity is now a first-class column).

CREATE TABLE qase_admin_approval_requests (
	id uuid PRIMARY KEY,
	operation text NOT NULL,
	parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
	status text NOT NULL DEFAULT 'pending',
	requested_by_admin_id uuid NOT NULL,
	decided_by_admin_id uuid,
	decided_at timestamptz,
	decision_reason text,
	expires_at timestamptz NOT NULL,
	executed_by_admin_id uuid,
	executed_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qase_admin_approvals_operation_shape CHECK (char_length(operation) <= 128 AND operation ~ '^[a-z0-9_.]+$'),
	CONSTRAINT qase_admin_approvals_status_allowed CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'executed')),
	CONSTRAINT qase_admin_approvals_parameters_shape CHECK (
		jsonb_typeof(parameters) = 'object'
		AND pg_column_size(parameters) <= 16384
	),
	CONSTRAINT qase_admin_approvals_requested_by_fk FOREIGN KEY (requested_by_admin_id) REFERENCES qase_admins (id),
	CONSTRAINT qase_admin_approvals_decided_by_fk FOREIGN KEY (decided_by_admin_id) REFERENCES qase_admins (id),
	CONSTRAINT qase_admin_approvals_executed_by_fk FOREIGN KEY (executed_by_admin_id) REFERENCES qase_admins (id),
	CONSTRAINT qase_admin_approvals_expiry CHECK (expires_at > created_at),
	CONSTRAINT qase_admin_approvals_decision_shape CHECK (
		(decided_by_admin_id IS NULL AND decided_at IS NULL AND decision_reason IS NULL)
		OR (decided_by_admin_id IS NOT NULL AND decided_at IS NOT NULL)
	),
	CONSTRAINT qase_admin_approvals_pending_unexecuted CHECK (
		NOT (status = 'pending' AND (executed_by_admin_id IS NOT NULL OR executed_at IS NOT NULL))
	),
	CONSTRAINT qase_admin_approvals_executed_shape CHECK (
		(status = 'executed' AND executed_by_admin_id IS NOT NULL AND executed_at IS NOT NULL)
		OR (status <> 'executed' AND executed_by_admin_id IS NULL AND executed_at IS NULL)
	),
	CONSTRAINT qase_admin_approvals_no_self_decision CHECK (
		decided_by_admin_id IS NULL OR decided_by_admin_id <> requested_by_admin_id
	),
	CONSTRAINT qase_admin_approvals_decision_reason_shape CHECK (decision_reason IS NULL OR char_length(decision_reason) <= 512)
);

CREATE INDEX qase_admin_approvals_status_idx ON qase_admin_approval_requests (status, created_at DESC);
CREATE INDEX qase_admin_approvals_operation_idx ON qase_admin_approval_requests (operation, status);
CREATE INDEX qase_admin_approvals_requested_by_idx ON qase_admin_approval_requests (requested_by_admin_id);

COMMENT ON TABLE qase_admin_approval_requests IS 'Privileged-operation approvals: forward-only lifecycle, no self-approval (CHECK), executor identity recorded to prevent replay.';
