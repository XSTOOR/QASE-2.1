import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AuthError } from '../auth.js';
import { ADMIN_ROLES, publicAdmin, passwordRecord, verifyPassword, DUMMY_PASSWORD_HASH } from './adminAuth.js';
import { generateTotpSecret, newRecoveryCode, normalizeRecoveryCode, otpauthUri, verifyTotp } from './mfa.js';

/**
 * Postgres admin identity store implementing the same surface as the local
 * JSON backend (createAdminAuthService in adminAuth.js): load, login,
 * noteLoginFailure, verifyMfa, authenticate, logout, listSessions,
 * revokeSession, revokeAllSessions, enrollMfa, activateMfa,
 * recoveryCodeStatus, provision, listAdmins, setStatus,
 * check.
 *
 * Schema: migrations 046 (qase_admins, qase_admin_sessions,
 * qase_admin_mfa_provisional, qase_admin_login_attempts). Platform-level
 * tables — no tenant RLS; only the admin services reach them.
 *
 * Every mutation runs inside a single transaction against a dedicated
 * client so concurrent admin logins serialize exactly like the local
 * withLock() implementation.
 */

const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const PROVISIONAL_TTL_MS = 5 * 60 * 1000;
// Lockout thresholds deliberately match the LOCAL backend exactly
// (adminAuth.js) — the dual-backend contract is behavioral parity.
const MFA_ATTEMPTS_MAX = 3;
const MFA_LOCKOUT_MS = 15 * 60 * 1000;
const RECOVERY_ATTEMPTS_MAX = 5;
const RECOVERY_LOCKOUT_MS = 15 * 60 * 1000;
const LOGIN_ATTEMPTS_MAX = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

function assertAdminRole(role) {
	const normalized = String(role ?? '').trim().toLowerCase();
	if (!ADMIN_ROLES.includes(normalized)) {
		throw new AuthError('Unknown administrator role.', 'invalid_role', 400);
	}
	return normalized;
}

function sha256Hex(value) {
	return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function newToken() {
	return randomBytes(32).toString('base64url');
}

function safeMetaText(value) {
	if (typeof value !== 'string') return undefined;
	const text = value.trim();
	return text && text.length <= 128 ? text : null;
}

/** Row → the admin object shape shared with the local backend. */
function rowToAdmin(row) {
	return {
		id: row.id,
		email: row.email,
		displayName: row.display_name ?? row.email.split('@')[0],
		passwordHash: row.password_hash,
		role: row.role,
		status: row.status,
		loginAttempts: Number(row.login_attempts ?? 0),
		loginAttemptAt: row.login_attempt_at === null || row.login_attempt_at === undefined
			? null
			: Number(row.login_attempt_at),
		createdAt: Date.parse(row.created_at),
		updatedAt: Date.parse(row.updated_at),
		lastLoginAt: row.last_login_at ? Date.parse(row.last_login_at) : null,
		mfa: row.mfa_totp_secret === null || row.mfa_totp_secret === undefined
			? null
			: {
				secret: row.mfa_totp_secret,
				confirmedAt: row.mfa_enrolled ? 1 : null,
				attempts: Number(row.mfa_attempts ?? 0),
				attemptsAt: Number(row.mfa_attempts_at ?? 0)
			},
		recoveryAttempts: Number(row.recovery_attempts ?? 0),
		recoveryAttemptsAt: Number(row.recovery_attempts_at ?? 0),
		recoveryCodes: (row.mfa_recovery_codes ?? []).map(code => ({
			codeHash: code.codeHash,
			usedAt: code.used_at ? Date.parse(code.used_at) : undefined
		})),
		sessions: []
	};
}

export function createPostgresAdminAuthStore(options = {}) {
	const pool = options.pool;
	const now = options.now ?? (() => Date.now());
	if (!pool || typeof pool.connect !== 'function') {
		throw new TypeError('createPostgresAdminAuthStore requires a pg pool.');
	}

	async function withClient(work) {
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			const result = await work(client);
			await client.query('COMMIT');
			return result;
		} catch (error) {
			await client.query('ROLLBACK').catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async function findAdmin(client, email) {
		const { rows } = await client.query(
			'SELECT * FROM qase_admins WHERE email = $1 FOR UPDATE',
			[email]
		);
		return rows[0] ? rowToAdmin(rows[0]) : undefined;
	}

	async function findAdminById(client, adminId) {
		const { rows } = await client.query(
			'SELECT * FROM qase_admins WHERE id = $1 FOR UPDATE',
			[adminId]
		);
		return rows[0] ? rowToAdmin(rows[0]) : undefined;
	}

	/** Writes the admin state columns that login/MFA paths mutate. */
	async function saveAdminAuthState(client, admin) {
		await client.query(
			`UPDATE qase_admins SET
				display_name = $2,
				mfa_totp_secret = $3,
				mfa_enrolled = $4,
				mfa_attempts = $5,
				mfa_attempts_at = $6,
				recovery_attempts = $7,
				recovery_attempts_at = $8,
				mfa_recovery_codes = $9::jsonb,
				login_attempts = $10,
				login_attempt_at = $11,
				last_login_at = $12,
				updated_at = CURRENT_TIMESTAMP
			WHERE id = $1`,
			[
				admin.id,
				admin.displayName ?? null,
				admin.mfa?.secret ?? null,
				admin.mfa?.confirmedAt ? true : false,
				admin.mfa?.attempts ?? 0,
				admin.mfa?.attemptsAt ?? null,
				admin.recoveryAttempts ?? 0,
				admin.recoveryAttemptsAt ?? null,
				JSON.stringify((admin.recoveryCodes ?? []).map(code => ({
					codeHash: code.codeHash,
					usedAt: code.usedAt ? new Date(code.usedAt).toISOString() : null
				}))),
				admin.loginAttempts ?? 0,
				admin.loginAttemptAt ?? null,
				admin.lastLoginAt ? new Date(admin.lastLoginAt) : null
			]
		);
	}

	async function load() {
		await pool.query('SELECT 1');
	}

	async function login({ email, password }, meta = {}) {
		const normalized = String(email ?? '').trim().toLowerCase();
		return withClient(async client => {
			const admin = await findAdmin(client, normalized);
			const valid = await verifyPassword(password ?? '', admin?.passwordHash ?? DUMMY_PASSWORD_HASH);
			const failure = new AuthError('Email or password is incorrect.', 'invalid_credentials', 401);
			if (!admin || admin.status !== 'active' || !valid) throw failure;
			// Lockout parity with the local backend: 5 failures within 15 minutes.
			const locked = (admin.loginAttempts ?? 0) >= LOGIN_ATTEMPTS_MAX
				&& typeof admin.loginAttemptAt === 'number'
				&& admin.loginAttemptAt + LOGIN_LOCKOUT_MS > now();
			if (locked) {
				throw new AuthError('Too many incorrect attempts. Try again in 15 minutes.', 'too_many_attempts', 429);
			}
			admin.lastLoginAt = now();
			admin.loginAttempts = 0;
			const provisionalToken = newToken();
			await client.query(
				`INSERT INTO qase_admin_mfa_provisional (id, admin_id, token_hash, expires_at)
				 VALUES ($1, $2, $3, $4)`,
				[randomUUID(), admin.id, sha256Hex(provisionalToken), new Date(now() + PROVISIONAL_TTL_MS)]
			);
			await saveAdminAuthState(client, admin);
			return { provisionalToken, requiresMfa: true, admin: publicAdmin(admin) };
		});
	}

	/** Wrong-password attempt accounting (invoked by the API on login failure). */
	async function noteLoginFailure(email) {
		const normalized = String(email ?? '').trim().toLowerCase();
		if (!normalized) return;
		await withClient(async client => {
			const admin = await findAdmin(client, normalized);
			if (!admin) return;
			admin.loginAttempts = (admin.loginAttempts ?? 0) + 1;
			admin.loginAttemptAt = now();
			await saveAdminAuthState(client, admin);
		});
	}

	async function verifyMfa(input, meta = {}) {
		const provisionalToken = String(input?.provisionalToken ?? '');
		const provisionalHash = sha256Hex(provisionalToken);
		const outcome = await withClient(async client => {
			const { rows } = await client.query(
				`SELECT id, admin_id, expires_at, consumed_at
				 FROM qase_admin_mfa_provisional
				 WHERE token_hash = $1
				 FOR UPDATE`,
				[provisionalHash]
			);
			const record = rows[0];
			if (!record || record.consumed_at || Date.parse(record.expires_at) <= now()) {
				throw new AuthError('This login session is invalid or has expired. Sign in again.', 'invalid_or_expired_login', 401);
			}
			const admin = await findAdminById(client, record.admin_id);
			if (!admin || admin.status !== 'active') {
				throw new AuthError('This login session is invalid or has expired. Sign in again.', 'invalid_or_expired_login', 401);
			}

			// MFA lockout parity with the local backend: 3 wrong TOTP codes
			// within 15 minutes locks the TOTP step (recovery codes remain
			// usable under their own counter).
			const mfaLocked = (admin.mfa?.attempts ?? 0) >= MFA_ATTEMPTS_MAX
				&& typeof admin.mfa?.attemptsAt === 'number'
				&& admin.mfa.attemptsAt + MFA_LOCKOUT_MS > now();
			if (mfaLocked && !input?.recoveryCode) {
				throw new AuthError('Too many incorrect codes. Try again in 15 minutes or use a recovery code.', 'too_many_attempts', 429);
			}

			const finish = async () => {
				await client.query('UPDATE qase_admin_mfa_provisional SET consumed_at = CURRENT_TIMESTAMP WHERE id = $1', [record.id]);
				const token = newToken();
				const csrf = newToken();
				await client.query(
					`INSERT INTO qase_admin_sessions (id, admin_id, token_hash, role, csrf_hash, expires_at, ip, user_agent)
					 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
					[randomUUID(), admin.id, sha256Hex(token), admin.role, sha256Hex(csrf), new Date(now() + ADMIN_SESSION_TTL_MS),
					 safeMetaText(meta.ip), safeMetaText(meta.device)]
				);
				admin.lastLoginAt = now();
				await saveAdminAuthState(client, admin);
				return { token, csrf, admin: publicAdmin(admin), sessionId: null };
			};

			// Recovery-code path: usable during the TOTP lockout, guarded by
			// its own 5-strike / 15-minute counter (local-backend parity).
			if (input?.recoveryCode) {
				const normalizedCode = normalizeRecoveryCode(String(input.recoveryCode));
				const codeInvalid = new AuthError('This recovery code is invalid or has already been used.', 'invalid_or_expired_code', 400);
				if (!normalizedCode) throw codeInvalid;
				const recoveryLocked = (admin.recoveryAttempts ?? 0) >= RECOVERY_ATTEMPTS_MAX
					&& typeof admin.recoveryAttemptsAt === 'number'
					&& admin.recoveryAttemptsAt + RECOVERY_LOCKOUT_MS > now();
				if (recoveryLocked) {
					throw new AuthError('Too many incorrect attempts. Try again in 15 minutes.', 'too_many_attempts', 429);
				}
				const entry = (admin.recoveryCodes ?? []).find(
					code => code.usedAt === undefined && code.codeHash === sha256Hex(normalizedCode));
				if (!entry) {
					admin.recoveryAttempts = (admin.recoveryAttempts ?? 0) + 1;
					admin.recoveryAttemptsAt = now();
					await saveAdminAuthState(client, admin);
					throw codeInvalid;
				}
				entry.usedAt = now();
				admin.recoveryAttempts = 0;
				admin.recoveryAttemptsAt = 0;
				admin.mfa ??= {};
				admin.mfa.attempts = 0;
				admin.mfa.attemptsAt = 0;
				return finish();
			}

			// TOTP path.
			if (!admin.mfa?.secret || !admin.mfa.confirmedAt) {
				throw new AuthError('MFA is not enrolled for this account. Use a recovery code or re-provision.', 'mfa_not_enrolled', 400);
			}
			const matched = verifyTotp(admin.mfa.secret, String(input?.code ?? ''), { now });
			if (matched === undefined) {
				admin.mfa.attempts = (admin.mfa?.attempts ?? 0) + 1;
				admin.mfa.attemptsAt = now();
				await saveAdminAuthState(client, admin);
				throw new AuthError('This code is incorrect or has expired.', 'invalid_or_expired_code', 400);
			}
			admin.mfa.attempts = 0;
			admin.mfa.attemptsAt = 0;
			return finish();
		});
	}

	async function authenticate(token) {
		if (typeof token !== 'string' || token.length < 20) return undefined;
		const { rows } = await pool.query(
			`SELECT s.id AS session_id, s.expires_at, s.revoked_at,
					a.id AS admin_id, a.email, a.role, a.status, a.mfa_enrolled,
					a.created_at, a.last_login_at, a.display_name
			 FROM qase_admin_sessions s
			 JOIN qase_admins a ON a.id = s.admin_id
			 WHERE s.token_hash = $1`,
			[sha256Hex(token)]
		);
		const row = rows[0];
		if (!row || row.revoked_at || Date.parse(row.expires_at) <= now() || row.status !== 'active') {
			return undefined;
		}
		// Lazy last-seen flush (same policy as the local backend).
		pool.query('UPDATE qase_admin_sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE id = $1', [row.session_id]).catch(() => {});
		return {
			admin: {
				id: row.admin_id,
				email: row.email,
				displayName: row.display_name,
				role: row.role,
				status: row.status,
				mfaEnrolled: Boolean(row.mfa_enrolled),
				createdAt: Date.parse(row.created_at),
				lastLoginAt: row.last_login_at ? Date.parse(row.last_login_at) : null
			},
			sessionId: row.session_id,
			role: row.role
		};
	}

	async function logout(token) {
		await pool.query(
			'UPDATE qase_admin_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE token_hash = $1 AND revoked_at IS NULL',
			[sha256Hex(String(token ?? ''))]
		);
	}

	async function listSessions(adminId) {
		const { rows } = await pool.query(
			`SELECT id, created_at, last_seen_at, expires_at, revoked_at, ip, user_agent
			 FROM qase_admin_sessions
			 WHERE admin_id = $1 AND revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP
			 ORDER BY created_at DESC`,
			[adminId]
		);
		if (rows.length === 0) {
			const admin = await pool.query('SELECT id FROM qase_admins WHERE id = $1', [adminId]);
			if (admin.rowCount === 0) throw new AuthError('Administrator not found.', 'not_found', 404);
		}
		return rows.map(row => ({
			id: row.id,
			createdAt: Date.parse(row.created_at),
			lastSeenAt: row.last_seen_at ? Date.parse(row.last_seen_at) : null,
			expiresAt: Date.parse(row.expires_at),
			ip: row.ip ?? null,
			device: row.user_agent ?? null
		}));
	}

	async function revokeSession(adminId, sessionId) {
		const { rowCount } = await pool.query(
			`UPDATE qase_admin_sessions
			 SET revoked_at = CURRENT_TIMESTAMP
			 WHERE id = $1 AND admin_id = $2 AND revoked_at IS NULL`,
			[sessionId, adminId]
		);
		return rowCount > 0;
	}

	async function revokeAllSessions(adminId) {
		await pool.query(
			'UPDATE qase_admin_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE admin_id = $1 AND revoked_at IS NULL',
			[adminId]
		);
	}

	async function enrollMfa(adminId) {
		const outcome = await withClient(async client => {
			const admin = await findAdminById(client, adminId);
			if (!admin || admin.status !== 'active') throw new AuthError('Administrator not found.', 'not_found', 404);
			const secret = generateTotpSecret();
			admin.mfa = { secret, confirmedAt: null, attempts: 0, attemptsAt: 0 };
			await saveAdminAuthState(client, admin);
			return { secret, otpauthUri: otpauthUri({ secret, email: admin.email }) };
		});
		return outcome;
	}

	async function activateMfa(adminId, code) {
		return withClient(async client => {
			const admin = await findAdminById(client, adminId);
			if (!admin || admin.status !== 'active') throw new AuthError('Administrator not found.', 'not_found', 404);
			if (!admin.mfa?.secret || admin.mfa.confirmedAt) {
				throw new AuthError('MFA enrollment is not pending for this account.', 'mfa_not_pending', 400);
			}
			if (verifyTotp(admin.mfa.secret, String(code ?? ''), { now }) === undefined) {
				throw new AuthError('This code is incorrect or has expired. Scan the QR again and retry.', 'invalid_or_expired_code', 400);
			}
			admin.mfa.confirmedAt = now();
			const codes = Array.from({ length: 10 }, newRecoveryCode);
			admin.recoveryCodes = codes.map(code => ({ codeHash: sha256Hex(code) }));
			await saveAdminAuthState(client, admin);
			return { recoveryCodes: codes };
		});
	}

	async function recoveryCodeStatus(adminId) {
		const { rows } = await pool.query(
			'SELECT mfa_recovery_codes FROM qase_admins WHERE id = $1',
			[adminId]
		);
		const codes = rows[0]?.mfa_recovery_codes ?? [];
		return { total: codes.length, unused: codes.filter(code => !code.used_at).length };
	}

	async function provision({ email, password, displayName, role = 'super_admin', requireMfaEnrollment = true }) {
		if (!requireMfaEnrollment) {
			throw new AuthError('Administrators must enroll in MFA. MFA cannot be disabled at provisioning.', 'mfa_required', 400);
		}
		return withClient(async client => {
			const normalized = String(email ?? '').trim().toLowerCase();
			const { rowCount } = await client.query('SELECT 1 FROM qase_admins WHERE email = $1', [normalized]);
			if (rowCount > 0) {
				throw new AuthError('An administrator with that email already exists.', 'email_taken', 409);
			}
			const passwordHash = await passwordRecord(password);
			const adminId = randomUUID();
			const name = typeof displayName === 'string' && displayName.trim()
				? displayName.trim().slice(0, 120)
				: normalized.split('@')[0];
			const { rows } = await client.query(
				`INSERT INTO qase_admins (id, email, display_name, password_hash, role)
				 VALUES ($1, $2, $3, $4, $5)
				 RETURNING id, email, display_name, role, status, mfa_enrolled, created_at, last_login_at`,
				[adminId, normalized, name, passwordHash, assertAdminRole(role)]
			);
			const row = rows[0];
			return {
				id: row.id,
				email: row.email,
				displayName: row.display_name,
				role: row.role,
				status: row.status,
				mfaEnrolled: Boolean(row.mfa_enrolled),
				createdAt: Date.parse(row.created_at),
				lastLoginAt: row.last_login_at ? Date.parse(row.last_login_at) : null
			};
		});
	}

	async function listAdmins() {
		const { rows } = await pool.query(
			'SELECT id, email, display_name, role, status, mfa_enrolled, created_at, last_login_at FROM qase_admins ORDER BY created_at'
		);
		return rows.map(row => ({
			id: row.id,
			email: row.email,
			displayName: row.display_name,
			role: row.role,
			status: row.status,
			mfaEnrolled: Boolean(row.mfa_enrolled),
			createdAt: Date.parse(row.created_at),
			lastLoginAt: row.last_login_at ? Date.parse(row.last_login_at) : null
		}));
	}

	async function setStatus(adminId, status) {
		return withClient(async client => {
			const admin = await findAdminById(client, adminId);
			if (!admin) throw new AuthError('Administrator not found.', 'not_found', 404);
			if (!['active', 'suspended'].includes(status)) {
				throw new AuthError('Invalid administrator status.', 'invalid_status', 400);
			}
			await client.query('UPDATE qase_admins SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [adminId, status]);
			if (status !== 'active') {
				await client.query(
					'UPDATE qase_admin_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE admin_id = $1 AND revoked_at IS NULL',
					[adminId]
				);
			}
			return {
				id: admin.id,
				email: admin.email,
				displayName: admin.displayName,
				role: admin.role,
				status,
				mfaEnrolled: Boolean(admin.mfa?.confirmedAt),
				createdAt: admin.createdAt,
				lastLoginAt: admin.lastLoginAt ?? null
			};
		});
	}

	async function check() {
		const { rows } = await pool.query('SELECT count(*)::int AS count FROM qase_admins');
		return { ready: true, backend: 'postgres', admins: rows[0]?.count ?? 0 };
	}

	return {
		load, login, noteLoginFailure, verifyMfa, authenticate, logout,
		listSessions, revokeSession, revokeAllSessions,
		enrollMfa, activateMfa, recoveryCodeStatus,
		provision, listAdmins, setStatus,
		check
	};
}

export { ADMIN_SESSION_TTL_MS, PROVISIONAL_TTL_MS, MFA_ATTEMPTS_MAX, MFA_LOCKOUT_MS, LOGIN_ATTEMPTS_MAX, LOGIN_LOCKOUT_MS };
