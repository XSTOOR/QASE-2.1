-- Qase PostgreSQL migration 050: admin notifications.
--
-- Notifications surfaced in the admin portal (security alerts, approval
-- requests, infrastructure anomalies, governance events). Inserted by admin
-- services; read state is per-admin (read_at set once, idempotent).

CREATE TABLE qase_admin_notifications (
	id uuid PRIMARY KEY,
	kind text NOT NULL,
	severity text NOT NULL DEFAULT 'info',
	title text NOT NULL,
	body text,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	expires_at timestamptz,
	CONSTRAINT qase_admin_notifications_kind_allowed CHECK (kind IN (
		'security_alert', 'approval_request', 'approval_decided', 'approval_expired',
		'infrastructure', 'governance', 'quota_exceeded', 'system', 'settings'
	)),
	CONSTRAINT qase_admin_notifications_severity_allowed CHECK (severity IN ('info', 'warning', 'critical')),
	CONSTRAINT qase_admin_notifications_title_shape CHECK (char_length(title) <= 256 AND char_length(title) > 0),
	CONSTRAINT qase_admin_notifications_body_shape CHECK (body IS NULL OR char_length(body) <= 4096),
	CONSTRAINT qase_admin_notifications_expiry_shape CHECK (expires_at IS NULL OR expires_at > created_at)
);

CREATE INDEX qase_admin_notifications_recent_idx ON qase_admin_notifications (created_at DESC);
CREATE INDEX qase_admin_notifications_kind_idx ON qase_admin_notifications (kind, created_at DESC) WHERE kind IN ('security_alert', 'infrastructure', 'governance');
CREATE INDEX qase_admin_notifications_expiry_idx ON qase_admin_notifications (expires_at) WHERE expires_at IS NOT NULL;

-- Per-admin read markers, separate so one admin reading a notification
-- does not mark it read for others.

CREATE TABLE qase_admin_notification_reads (
	notification_id uuid NOT NULL,
	admin_id uuid NOT NULL,
	read_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	PRIMARY KEY (notification_id, admin_id),
	CONSTRAINT qase_admin_notification_reads_notification_fk FOREIGN KEY (notification_id) REFERENCES qase_admin_notifications (id) ON DELETE CASCADE,
	CONSTRAINT qase_admin_notification_reads_admin_fk FOREIGN KEY (admin_id) REFERENCES qase_admins (id) ON DELETE CASCADE
);

COMMENT ON TABLE qase_admin_notifications IS 'Admin-portal notifications (security alerts, approvals, infrastructure, governance); per-admin read state in qase_admin_notification_reads.';
