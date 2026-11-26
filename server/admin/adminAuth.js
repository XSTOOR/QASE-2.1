import { promisify } from 'node:util';
import { randomBytes, randomUUID, createHash, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AuthError, normalizeEmail, validatePassword } from '../auth.js';
import { verifyTotp, generateTotpSecret, otpauthUri, newRecoveryCode, normalizeRecoveryCode } from './mfa.js';
import { createAdminThrottle } from './adminThrottle.js';

/**
 * Admin identity service (#21519, Phase 1).
 *
 * Dual-backend like every QASE service: this module is the LOCAL JSON
 * implementation (`.qase/admin/admins.json`, atomic tmp+rename, 0600). The
 * Postgres repository lands with Phase 3 (#21524) behind the same interface.
 *
 * Conventions deliberately mirror server/auth.js: scrypt hashing, token
 * hash-at-rest, dummy-hash oracle resistance, lockout counters. Sessions and
 * recovery codes live here too so one atomic file governs the whole identity.
 */

const scrypt = promisify(scryptCallback);

const ADMIN_FILE = path.join(process.cwd(), '.qase', 'admin', 'admins.json');

export const DUMMY_PASSWORD_HASH = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
/** Sentinel marking a rejected no-MFA provisioning request (see provision()). */
const REJECT_NO_MFA = Symbol('reject-no-mfa');
const PASSWORD_MAX_LENGTH = 200;

/** Admin session TTL — deliberately shorter than the user plane's 30 days. */
export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
/** Provisional (pre-MFA) login token TTL. */
const PROVISIONAL_TTL_MS = 5 * 60 * 1000;
/** Failed logins before lockout, per account. */
const LOGIN_ATTEMPTS_MAX = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
/** Wrong MFA codes before the MFA step locks. */
const MFA_ATTEMPTS_MAX = 3;
const MFA_LOCKOUT_MS = 15 * 60 * 1000;
/** Wrong recovery codes before lockout. */
const RECOVERY_ATTEMPTS_MAX = 5;
const RECOVERY_LOCKOUT_MS = 15 * 60 * 1000;

export const ADMIN_ROLES = Object.freeze([
	'super_admin', 'platform_admin', 'organization_admin', 'project_admin',
	'security_admin', 'operations_admin', 'support_admin', 'read_only_admin'
]);

function tokenHash(token) {
	return createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function newToken() {
	return randomBytes(32).toString('base64url');
}

function csrfToken() {
	return randomBytes(24).toString('base64url');
}

export function passwordRecord(password) {
	validatePassword(password);
	const salt = randomBytes(16);
	const N = 16_384;
	const r = 8;
	const p = 1;
	return scrypt(password, salt, 32, { N, r, p, maxmem: 64 * 1024 * 1024 }).then(key =>
		`scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${Buffer.from(key).toString('base64url')}`
	);
}

export async function verifyPassword(password, encoded) {
	if (typeof password !== 'string' || password.length > PASSWORD_MAX_LENGTH) return false;
	if (typeof encoded !== 'string') return false;
	const [, n, r, p, saltText, digestText] = encoded.split('$');
	const N = Number(n);
	const R = Number(r);
	const P = Number(p);
	if (!Number.isSafeInteger(N) || !Number.isSafeInteger(R) || !Number.isSafeInteger(P)
		|| N < 16_384 || R < 1 || P < 1 || !saltText || !digestText) return false;
	try {
		const expected = Buffer.from(digestText, 'base64url');
		const actual = Buffer.from(await scrypt(password, Buffer.from(saltText, 'base64url'), expected.length, {
			N, r: R, p: P, maxmem: 64 * 1024 * 1024
		}));
		return actual.length === expected.length && timingSafeEqual(actual, expected);
	} catch {
		return false;
	}
}

function assertAdminRole(role) {
	if (!ADMIN_ROLES.includes(role)) throw new AuthError('Unknown administrator role.', 'invalid_role', 400);
	return role;
}

export function publicAdmin(admin) {
	// Never expose MFA secrets, recovery-code hashes, or password hashes.
	return Object.freeze({
		id: admin.id,
		email: admin.email,
		displayName: admin.displayName,
		role: admin.role,
		status: admin.status,
		mfaEnrolled: Boolean(admin.mfa?.confirmedAt),
		createdAt: admin.createdAt,
		lastLoginAt: admin.lastLoginAt ?? null
	});
}

async function withLock(state, work) {
	const prior = state.lock;
	let release;
	state.lock = new Promise(resolve => { release = resolve; });
	await prior;
	const snapshot = structuredClone(state.data);
	try { return await work(); } catch (error) { state.data = snapshot; throw error; } finally { release(); }
}

export function createAdminAuthService(options = {}) {
	const now = options.now ?? (() => Date.now());
	const file = options.file ?? ADMIN_FILE;
	const environment = options.environment ?? process.env;
	const consumeAdminAttempt = options.adminThrottle ?? createAdminThrottle({ now });
	const state = { loaded: false, data: { version: 1, admins: [] }, lock: Promise.resolve() };

	async function persist() {
		await fs.promises.mkdir(path.dirname(file), { recursive: true });
		const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
		await fs.promises.writeFile(temporary, JSON.stringify(state.data), { mode: 0o600 });
		await fs.promises.rename(temporary, file);
	}

	async function load() {
		if (state.loaded) return;
		try {
			const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
			if (parsed?.version === 1 && Array.isArray(parsed.admins)) {
				state.data = parsed;
			}
		} catch (error) {
			if (error?.code !== 'ENOENT') throw new Error('The admin identity store is unreadable.');
		}
		state.loaded = true;
	}

	function findAdmin(id) {
		return state.data.admins.find(admin => admin.id === id);
	}

	function findAdminByEmail(email) {
		return state.data.admins.find(admin => admin.email === email);
	}

	function cleanSessions() {
		const time = now();
		for (const admin of state.data.admins) {
			if (Array.isArray(admin.sessions)) {
				admin.sessions = admin.sessions.filter(session => session.expiresAt > time);
			}
		}
	}

	/**
	 * Password login. Returns a provisional outcome requiring MFA; the admin
	 * session is only issued after a verified TOTP or recovery code.
	 */
	async function login(input, meta = {}) {
		await load();
		const email = normalizeEmail(input?.email);
		const admin = findAdminByEmail(email);
		const valid = await verifyPassword(input?.password, admin?.passwordHash ?? DUMMY_PASSWORD_HASH);
		const failure = new AuthError('Email or password is incorrect.', 'invalid_credentials', 401);
		if (!admin || admin.status !== 'active' || !valid) throw failure;
		const locked = (admin.loginAttempts ?? 0) >= LOGIN_ATTEMPTS_MAX
			&& typeof admin.loginAttemptsAt === 'number'
			&& admin.loginAttemptsAt + LOGIN_LOCKOUT_MS > now();
		if (locked) throw new AuthError('Too many incorrect attempts. Try again in 15 minutes.', 'too_many_attempts', 429);
		admin.lastLoginAt = now();
		admin.loginAttempts = 0;
		// Provisional token: short-lived, single-use, bound to this admin. The
		// MFA step consumes it. Only the hash is persisted.
		const provisional = newToken();
		admin.provisionalLogin = { tokenHash: tokenHash(provisional), expiresAt: now() + PROVISIONAL_TTL_MS };
		await persist();
		return { provisionalToken: provisional, requiresMfa: true, admin: publicAdmin(admin) };
	}

	/** Wrong-password attempt accounting (invoked by the API on login failure). */
	async function noteLoginFailure(email) {
		await load();
		const admin = findAdminByEmail(String(email ?? '').trim().toLowerCase());
		if (!admin) return;
		admin.loginAttempts = (admin.loginAttempts ?? 0) + 1;
		admin.loginAttemptsAt = now();
		await persist();
	}

	/**
	 * MFA step. Verifies the provisional token, then a TOTP code or a recovery
	 * code, and issues the admin session (token + CSRF).
	 */
	async function verifyMfa(input, meta = {}) {
		await load();
		const outcome = await withLock(state, async () => {
			const token = String(input?.provisionalToken ?? '');
			if (typeof token !== 'string' || token.length < 20) {
				throw new AuthError('This login session is invalid or has expired. Sign in again.', 'invalid_or_expired_login', 401);
			}
			const admin = state.data.admins.find(candidate =>
				candidate.provisionalLogin?.tokenHash === tokenHash(token));
			const invalid = new AuthError('This login session is invalid or has expired. Sign in again.', 'invalid_or_expired_login', 401);
			if (!admin || admin.status !== 'active') throw invalid;
			const provisional = admin.provisionalLogin;
			if (provisional.expiresAt <= now()) throw invalid;

			const mfaLocked = (admin.mfa?.attempts ?? 0) >= MFA_ATTEMPTS_MAX
				&& typeof admin.mfa?.attemptsAt === 'number'
				&& admin.mfa.attemptsAt + MFA_LOCKOUT_MS > now();
			if (mfaLocked && !input?.recoveryCode) {
				return { error: new AuthError('Too many incorrect codes. Try again in 15 minutes or use a recovery code.', 'too_many_attempts', 429) };
			}

			// Recovery-code path: usable even during the TOTP lockout (rate-limited
			// by its own counter). Consumes one code and issues the session.
			if (input?.recoveryCode) {
				const normalized = normalizeRecoveryCode(input.recoveryCode);
				const codeInvalid = new AuthError('This recovery code is invalid or has already been used.', 'invalid_or_expired_code', 400);
				if (!normalized) return { error: codeInvalid };
				const recoveryLocked = (admin.recoveryAttempts ?? 0) >= RECOVERY_ATTEMPTS_MAX
					&& typeof admin.recoveryAttemptsAt === 'number'
					&& admin.recoveryAttemptsAt + RECOVERY_LOCKOUT_MS > now();
				if (recoveryLocked) return { error: new AuthError('Too many incorrect attempts. Try again in 15 minutes.', 'too_many_attempts', 429) };
				const code = (admin.recoveryCodes ?? []).find(candidate => candidate.codeHash === tokenHash(normalized));
				if (!code || code.usedAt !== undefined) {
					admin.recoveryAttempts = (admin.recoveryAttempts ?? 0) + 1;
					admin.recoveryAttemptsAt = now();
					await persist();
					return { error: codeInvalid };
				}
				code.usedAt = now();
				admin.recoveryAttempts = 0;
				admin.recoveryAttemptsAt = 0;
				admin.mfa ??= {};
				admin.mfa.attempts = 0;
				admin.mfa.attemptsAt = 0;
				delete admin.provisionalLogin;
				admin.sessions ??= [];
				admin.sessions.push(makeSession(meta));
				await persist();
				return issueSessionResult(admin);
			}

			// TOTP path.
			if (!admin.mfa?.secret || !admin.mfa.confirmedAt) {
				return { error: new AuthError('MFA is not enrolled for this account. Use a recovery code or re-provision.', 'mfa_not_enrolled', 400) };
			}
			const matched = verifyTotp(admin.mfa.secret, String(input?.code ?? ''), { now });
			if (matched === undefined) {
				admin.mfa.attempts = (admin.mfa.attempts ?? 0) + 1;
				admin.mfa.attemptsAt = now();
				await persist();
				return { error: new AuthError('This code is incorrect or has expired.', 'invalid_or_expired_code', 400) };
			}
			admin.mfa.attempts = 0;
			admin.mfa.attemptsAt = 0;
			delete admin.provisionalLogin;
			admin.sessions ??= [];
			admin.sessions.push(makeSession(meta));
			await persist();
			return issueSessionResult(admin);
		});
		if (outcome?.error) throw outcome.error;
		return outcome;
	}

	function makeSession(meta) {
		return {
			id: randomUUID(),
			tokenHash: null, // filled by the caller-side token
			createdAt: now(),
			lastSeenAt: now(),
			expiresAt: now() + ADMIN_SESSION_TTL_MS,
			ip: safeMetaText(meta.ip),
			device: safeMetaText(meta.device)
		};
	}

	function safeMetaText(value) {
		if (typeof value !== 'string') return undefined;
		const text = value.trim();
		return text && text.length <= 128 ? text : undefined;
	}

	function issueSessionResult(admin) {
		// The session entry was pushed with a null token hash; replace it with the
		// real one in the same locked operation — recompute via a second pass is
		// unnecessary because the caller serialized under withLock.
		const session = admin.sessions[admin.sessions.length - 1];
		const token = newToken();
		session.tokenHash = tokenHash(token);
		return { token, csrf: csrfToken(), admin: publicAdmin(admin), sessionId: session.id };
	}

	/** Authenticate a session token; suspended admins fail closed. */
	async function authenticate(token) {
		await load();
		cleanSessions();
		if (typeof token !== 'string' || token.length < 20) return undefined;
		const hash = tokenHash(token);
		for (const admin of state.data.admins) {
			const session = (admin.sessions ?? []).find(candidate => candidate.tokenHash === hash && candidate.expiresAt > now());
			if (!session) continue;
			if (admin.status !== 'active') return undefined;
			session.lastSeenAt = now();
			// Persisting lastSeen on every request is too chatty; flush lazily.
			persist().catch(() => {});
			return { admin: publicAdmin(admin), sessionId: session.id, role: admin.role };
		}
		return undefined;
	}

	async function logout(token) {
		await load();
		return withLock(state, async () => {
			const hash = tokenHash(String(token ?? ''));
			for (const admin of state.data.admins) {
				if (Array.isArray(admin.sessions)) {
					const before = admin.sessions.length;
					admin.sessions = admin.sessions.filter(session => session.tokenHash !== hash);
					if (admin.sessions.length !== before) await persist();
				}
			}
		});
	}

	async function listSessions(adminId) {
		await load();
		const admin = findAdmin(adminId);
		if (!admin) throw new AuthError('Administrator not found.', 'not_found', 404);
		return (admin.sessions ?? []).map(session => ({
			id: session.id,
			createdAt: session.createdAt,
			lastSeenAt: session.lastSeenAt,
			expiresAt: session.expiresAt,
			ip: session.ip ?? null,
			device: session.device ?? null
		}));
	}

	async function revokeSession(adminId, sessionId) {
		await load();
		return withLock(state, async () => {
			const admin = findAdmin(adminId);
			if (!admin) throw new AuthError('Administrator not found.', 'not_found', 404);
			const before = (admin.sessions ?? []).length;
			admin.sessions = (admin.sessions ?? []).filter(session => session.id !== sessionId);
			if ((admin.sessions ?? []).length === before) return false;
			await persist();
			return true;
		});
	}

	async function revokeAllSessions(adminId) {
		await load();
		return withLock(state, async () => {
			const admin = findAdmin(adminId);
			if (!admin) throw new AuthError('Administrator not found.', 'not_found', 404);
			admin.sessions = [];
			await persist();
		});
	}

	/** Enrollment: generate a fresh secret + otpauth URI (not yet confirmed). */
	async function enrollMfa(adminId) {
		await load();
		return withLock(state, async () => {
			const admin = findAdmin(adminId);
			if (!admin || admin.status !== 'active') throw new AuthError('Administrator not found.', 'not_found', 404);
			const secret = generateTotpSecret();
			admin.mfa = { secret, confirmedAt: null, attempts: 0, attemptsAt: 0 };
			await persist();
			return { secret, otpauthUri: otpauthUri({ secret, email: admin.email }) };
		});
	}

	/** Activate: verify one code from the authenticator, confirm enrollment. */
	async function activateMfa(adminId, code) {
		await load();
		return withLock(state, async () => {
			const admin = findAdmin(adminId);
			if (!admin || admin.status !== 'active') throw new AuthError('Administrator not found.', 'not_found', 404);
			if (!admin.mfa?.secret || admin.mfa.confirmedAt) {
				throw new AuthError('MFA enrollment is not pending for this account.', 'mfa_not_pending', 400);
			}
			if (verifyTotp(admin.mfa.secret, String(code ?? ''), { now }) === undefined) {
				throw new AuthError('This code is incorrect or has expired. Scan the QR again and retry.', 'invalid_or_expired_code', 400);
			}
			admin.mfa.confirmedAt = now();
			// Mint a fresh recovery-code set on first confirmation; returned once.
			const codes = Array.from({ length: 10 }, newRecoveryCode);
			admin.recoveryCodes = codes.map(code => ({ codeHash: tokenHash(code) }));
			admin.recoveryAttempts = 0;
			admin.recoveryAttemptsAt = 0;
			await persist();
			return { recoveryCodes: codes };
		});
	}

	async function recoveryCodeStatus(adminId) {
		await load();
		const admin = findAdmin(adminId);
		if (!admin) return { total: 0, unused: 0 };
		const total = admin.recoveryCodes?.length ?? 0;
		return { total, unused: (admin.recoveryCodes ?? []).filter(code => code.usedAt === undefined).length };
	}

	/** Explicit provisioning (bootstrap CLI and future super-admin API). */
	async function provision({ email, password, displayName, role = 'super_admin', requireMfaEnrollment = true }) {
		await load();
		return withLock(state, async () => {
			const normalized = normalizeEmail(email);
			if (findAdminByEmail(normalized)) {
				throw new AuthError('An administrator with that email already exists.', 'email_taken', 409);
			}
			const admin = {
				id: randomUUID(),
				email: normalized,
				displayName: typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 120) : normalized.split('@')[0],
				passwordHash: await passwordRecord(password),
				role: assertAdminRole(role),
				status: 'active',
				createdAt: now(),
				updatedAt: now(),
				sessions: [],
				recoveryCodes: [],
				// MFA is mandatory on this plane: an admin without the mfa record
				// could never complete login (no TOTP secret, no recovery codes)
				// and would be permanently locked out. A falsy requireMfaEnrollment
				// is therefore rejected rather than honored.
				mfa: requireMfaEnrollment ? { secret: null, confirmedAt: null, attempts: 0, attemptsAt: 0 } : REJECT_NO_MFA
			};
			if (admin.mfa === REJECT_NO_MFA) {
				throw new AuthError('Administrators must enroll in MFA. MFA cannot be disabled at provisioning.', 'mfa_required', 400);
			}
			state.data.admins.push(admin);
			await persist();
			return publicAdmin(admin);
		});
	}

	async function listAdmins() {
		await load();
		return state.data.admins.map(publicAdmin);
	}

	async function setStatus(adminId, status) {
		await load();
		return withLock(state, async () => {
			const admin = findAdmin(adminId);
			if (!admin) throw new AuthError('Administrator not found.', 'not_found', 404);
			if (!['active', 'suspended'].includes(status)) throw new AuthError('Invalid administrator status.', 'invalid_status', 400);
			admin.status = status;
			admin.updatedAt = now();
			if (status !== 'active') {
				// Suspension revokes every live session immediately.
				admin.sessions = [];
				delete admin.provisionalLogin;
			}
			await persist();
			return publicAdmin(admin);
		});
	}

	async function check() {
		await load();
		return { ready: true, backend: 'local', admins: state.data.admins.length };
	}

	// Provisional-login consumption (anti-fixation): issuing a new provisional
	// token for the same admin replaces any earlier one (login() already
	// overwrites admin.provisionalLogin).

	return {
		load, login, noteLoginFailure, verifyMfa, authenticate, logout,
		listSessions, revokeSession, revokeAllSessions,
		enrollMfa, activateMfa, recoveryCodeStatus,
		provision, listAdmins, setStatus,
		consumeAdminAttempt, check
	};
}
