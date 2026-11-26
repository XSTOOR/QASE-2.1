-- Qase PostgreSQL migration 046: admin identity and sessions (admin control plane).
--
-- Platform-level admin accounts for the super-admin control plane. These
-- tables are deliberately NOT tenant-scoped: they hold no tenant data and
-- are only reachable through the admin services (requireAdminSession +
-- RBAC). No ROW LEVEL SECURITY is applied, matching the design decision
-- recorded in .drytis/specs/admin-control-plane-phase-3-database.md: admin
-- identity, sessions and audit are platform-plane state; tenant isolation
-- applies to user/org/project/execution data read THROUGH admin endpoints.
--
-- Password hashing mirrors the local backend: scrypt with the
-- scrypt$N$r$p$salt$digest envelope (see server/auth.js), stored as text.
-- Session tokens are stored as SHA-256 digests only, never raw.

CREATE TABLE qase_admins (
	id uuid PRIMARY KEY,
	email text NOT NULL,
	password_hash text NOT NULL,
	role text NOT NULL,
	status text NOT NULL DEFAULT 'active',
	mfa_enrolled boolean NOT NULL DEFAULT false,
	mfa_totp_secret text,
	mfa_recovery_codes jsonb NOT NULL DEFAULT '[]'::jsonb,
	login_attempts int NOT NULL DEFAULT 0,
	locked_until timestamptz,
	last_login_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qase_admins_email_unique UNIQUE (email),
	CONSTRAINT qase_admins_email_shape CHECK (email = lower(email) AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' AND char_length(email) <= 254),
	CONSTRAINT qase_admins_password_scrypt CHECK (password_hash ~ '^scrypt\$'),
	CONSTRAINT qase_admins_role_allowed CHECK (
		role IN (
			'super_admin', 'platform_admin', 'organization_admin', 'project_admin',
			'security_admin', 'operations_admin', 'support_admin', 'read_only_admin'
		)
	),
	CONSTRAINT qase_admins_status_allowed CHECK (status IN ('active', 'suspended')),
	CONSTRAINT qase_admins_recovery_codes_shape CHECK (
		jsonb_typeof(mfa_recovery_codes) = 'array'
		AND pg_column_size(mfa_recovery_codes) <= 8192
	),
	CONSTRAINT qase_admins_locked_only_when_attempts CHECK (
		locked_until IS NULL OR login_attempts > 0
	)
);

CREATE INDEX qase_admins_status_idx ON qase_admins (status) WHERE status <> 'active';
CREATE INDEX qase_admins_role_idx ON qase_admins (role);

COMMENT ON TABLE qase_admins IS 'Platform admin accounts for the /api/admin control plane. Platform-level (no tenant RLS); only the admin services may read or write it.';

-- Admin sessions: the token digest is stored, never the token. Revocation is
-- a DELETE (or status flip); sessions carry the role snapshot at issue time
-- so role changes do not silently extend stale privileges.

CREATE TABLE qase_admin_sessions (
	id uuid PRIMARY KEY,
	admin_id uuid NOT NULL,
	token_hash char(64) NOT NULL,
	role text NOT NULL,
	csrf_hash char(64) NOT NULL,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	expires_at timestamptz NOT NULL,
	revoked_at timestamptz,
	last_seen_at timestamptz,
	ip text,
	user_agent text,
	CONSTRAINT qase_admin_sessions_admin_fk FOREIGN KEY (admin_id) REFERENCES qase_admins (id) ON DELETE CASCADE,
	CONSTRAINT qase_admin_sessions_token_unique UNIQUE (token_hash),
	CONSTRAINT qase_admin_sessions_role_allowed CHECK (
		role IN (
			'super_admin', 'platform_admin', 'organization_admin', 'project_admin',
			'security_admin', 'operations_admin', 'support_admin', 'read_only_admin'
		)
	),
	CONSTRAINT qase_admin_sessions_ttl CHECK (expires_at > created_at),
	CONSTRAINT qase_admin_sessions_revocation CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);

CREATE INDEX qase_admin_sessions_admin_idx ON qase_admin_sessions (admin_id, expires_at DESC);
CREATE INDEX qase_admin_sessions_expiry_idx ON qase_admin_sessions (expires_at) WHERE revoked_at IS NULL;

COMMENT ON TABLE qase_admin_sessions IS 'Revocable admin sessions; SHA-256 token digests only; role is a snapshot of the issuing admin role.';

-- Provisional MFA-verification tokens: single-use, short-lived, issued at
-- password verification and consumed at TOTP/recovery-code verification.

CREATE TABLE qase_admin_mfa_provisional (
	id uuid PRIMARY KEY,
	admin_id uuid NOT NULL,
	token_hash char(64) NOT NULL,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	expires_at timestamptz NOT NULL,
	consumed_at timestamptz,
	CONSTRAINT qase_admin_mfa_provisional_admin_fk FOREIGN KEY (admin_id) REFERENCES qase_admins (id) ON DELETE CASCADE,
	CONSTRAINT qase_admin_mfa_provisional_token_unique UNIQUE (token_hash),
	CONSTRAINT qase_admin_mfa_provisional_ttl CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes'),
	CONSTRAINT qase_admin_mfa_provisional_consumed CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);

CREATE INDEX qase_admin_mfa_provisional_admin_idx ON qase_admin_mfa_provisional (admin_id, expires_at DESC);

COMMENT ON TABLE qase_admin_mfa_provisional IS 'Single-use provisional tokens bridging password verification and MFA verification.';

-- Login attempt accounting for lockout (mirrors LOGIN_ATTEMPTS_MAX in the
-- local backend). One row per admin per window.

CREATE TABLE qase_admin_login_attempts (
	admin_id uuid PRIMARY KEY,
	attempts int NOT NULL DEFAULT 0,
	window_started_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	locked_until timestamptz,
	CONSTRAINT qase_admin_login_attempts_admin_fk FOREIGN KEY (admin_id) REFERENCES qase_admins (id) ON DELETE CASCADE,
	CONSTRAINT qase_admin_login_attempts_nonnegative CHECK (attempts >= 0 AND attempts <= 100),
	CONSTRAINT qase_admin_login_attempts_lock_shape CHECK (locked_until IS NULL OR locked_until > window_started_at)
);

COMMENT ON TABLE qase_admin_login_attempts IS 'Per-admin failed-login counters backing the admin login lockout.';
