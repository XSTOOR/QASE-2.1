-- Qase PostgreSQL migration 052: admin identity parity columns.
--
-- Additive columns on qase_admins so the Postgres admin identity store can
-- mirror the LOCAL backend's behavior exactly (server/admin/adminAuth.js):
--   * display_name — provisioned alongside email (CLI/API).
--   * mfa_attempts / mfa_attempts_at — wrong-TOTP counter and its timestamp,
--     backing the 3-strike / 15-minute MFA lockout.
--   * recovery_attempts / recovery_attempts_at — wrong-recovery-code counter,
--     backing the 5-strike / 15-minute recovery lockout.
--   * login_attempt_at — timestamp of the last failed password login,
--     paired with login_attempts (047) for the 5-strike / 15-minute
--     account lockout. The local backend computes lockout from
--     count + timestamp rather than a locked_until flag, so
--     qase_admins.locked_until stays unused (its CHECK stays satisfied).
--
-- Purely additive; no existing column is altered.

ALTER TABLE qase_admins
	ADD COLUMN display_name text,
	ADD COLUMN mfa_attempts int NOT NULL DEFAULT 0,
	ADD COLUMN mfa_attempts_at bigint,
	ADD COLUMN recovery_attempts int NOT NULL DEFAULT 0,
	ADD COLUMN recovery_attempts_at bigint,
	ADD COLUMN login_attempt_at bigint;

ALTER TABLE qase_admins
	ADD CONSTRAINT qase_admins_attempt_counters_shape CHECK (
		mfa_attempts >= 0 AND mfa_attempts <= 100
		AND recovery_attempts >= 0 AND recovery_attempts <= 100
	);

ALTER TABLE qase_admins
	ADD CONSTRAINT qase_admins_display_name_shape CHECK (display_name IS NULL OR char_length(display_name) <= 120);

CREATE INDEX qase_admins_display_name_idx ON qase_admins (lower(display_name));

COMMENT ON COLUMN qase_admins.display_name IS 'Admin display name (optional); email local-part used when absent.';
COMMENT ON COLUMN qase_admins.mfa_attempts IS 'Consecutive wrong-TOTP attempts; 3 triggers a 15-minute MFA lockout (parity with the local backend).';
COMMENT ON COLUMN qase_admins.recovery_attempts IS 'Consecutive wrong-recovery-code attempts; 5 triggers a 15-minute lockout.';
COMMENT ON COLUMN qase_admins.login_attempt_at IS 'Epoch ms of the last failed password login; paired with login_attempts for the account lockout.';
