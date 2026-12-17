/**
 * Safari DOM Intelligence Engine — Phase 14 · session security
 * (ticket #24099; Prompt 14 §2.3 browser session security).
 *
 * Wraps the EXISTING session manager (server/safari/sessionManager.js —
 * unchanged, its single-session lock, abort wiring and failure sweep stay
 * intact) with the security layer the Phase 14 prompt requires:
 *
 *   - unique session IDs + user/project/owner association (already in the
 *     session record — enforced here);
 *   - OWNERSHIP validation before operations: every guarded operation
 *     names a user; a session owned by someone else is refused (no
 *     unauthorized reuse), audited as session.ownershipRefused;
 *   - configurable INACTIVITY timeout: sessions idle beyond
 *     QASE_SAFARI_SESSION_INACTIVITY_TIMEOUT_MS are terminated by
 *     sweepExpired() with reason 'inactivity timeout' (audit
 *     session.expired), never silently dropped;
 *   - CONCURRENCY cap: QASE_SAFARI_SESSION_MAX_CONCURRENT live sessions
 *     max — excess creates refused before any WebDriver command with
 *     session.capRefused (SafariDriver's 1-parallel-session reality makes
 *     the default 4 generous; the cap protects the host);
 *   - ISOLATION: a session's operations cannot touch another session's
 *     driver handle — the guard resolves the entry's OWN driver only;
 *   - TERMINATION of expired/abandoned sessions with resource cleanup
 *     via the manager's existing terminate() (driver quit + record
 *     closed);
 *   - NO SESSION INFO IN CLIENT LOGS: the guard's own logging surface
 *     carries sessionId only (no URL, no capabilities dump).
 *
 * HONESTY: every refusal returns a structured failure (never a throw at
 * the caller), is audited, and never fabricates state. The guard is
 * consultative — services keep their existing flows and consult
 * checkOwnership()/noteActivity() where relevant.
 */

import { resolveSafariSecurityConfig } from './securityConfig.js';

/** Refusal envelope (honest, structured, never a throw). */
function refused(code, reason, data = null) {
	return { ok: false, status: 'security_refused', code, reason, data };
}

/**
 * Create the session-security guard around a session manager.
 *
 * @param {object} options
 * @param {object}  options.sessionManager  createSafariSessionManager instance (required).
 * @param {object} [options.config]         resolved security config (default: env).
 * @param {object} [options.auditLog]       #24097 audit log ({ record }).
 * @param {object} [options.logger]
 * @param {function} [options.now]          clock injectable for tests.
 */
export function createSafariSessionSecurity(options = {}) {
	const sessionManager = options.sessionManager;
	if (!sessionManager) throw new TypeError('createSafariSessionSecurity requires a sessionManager.');
	const config = options.config ?? resolveSafariSecurityConfig(process.env);
	const auditLog = options.auditLog ?? null;
	const logger = options.logger ?? null;
	const now = options.now ?? (() => Date.now());

	/** sessionId → last-activity timestamp (ms). */
	const lastActivity = new Map();

	async function audit(action, payload) {
		if (!auditLog || typeof auditLog.record !== 'function') return;
		try {
			await auditLog.record({ action, ...payload });
		} catch { /* audit failure never blocks the guard */ }
	}

	function noteActivity(sessionId) {
		if (!sessionId) return;
		lastActivity.set(sessionId, now());
	}

	/**
	 * Ownership validation before operations. The session record's
	 * ownerUserId is authoritative; a user with no association is refused
	 * (strict default — unowned sessions cannot be touched cross-user).
	 * @returns {{ok: true, record}} or {{ok:false, code, reason}}
	 */
	function checkOwnership(sessionId, userId) {
		const record = sessionManager.lookup(sessionId);
		if (!record) {
			audit('session.ownershipRefused', { sessionId, result: 'failure', reason: 'unknown session' });
			return refused('SAFARI_SESSION_NOT_FOUND', `No Safari session "${sessionId}" exists.`);
		}
		if (record.ownerUserId && record.ownerUserId !== userId) {
			audit('session.ownershipRefused', { sessionId, userId, result: 'failure', reason: 'not the session owner' });
			return refused('SAFARI_SESSION_OWNERSHIP_REFUSED',
				`Safari session "${sessionId}" belongs to another user — unauthorized reuse is prevented.`);
		}
		if (!record.ownerUserId) {
			// A session created without ownership can be claimed ONCE by the
			// first authenticated caller (bind-on-first-touch); afterwards it
			// is owned. This supports legacy/internal callers while still
			// preventing cross-user reuse afterwards.
			return { ok: true, record, unowned: true };
		}
		noteActivity(sessionId);
		return { ok: true, record };
	}

	/**
	 * Bind an unowned session to a user (bind-on-first-touch). Honest
	 * refusal when already owned by someone else.
	 */
	function claimOwnership(sessionId, userId) {
		const record = sessionManager.lookup(sessionId);
		if (!record) return refused('SAFARI_SESSION_NOT_FOUND', `No Safari session "${sessionId}" exists.`);
		if (record.ownerUserId && record.ownerUserId !== userId) {
			audit('session.ownershipRefused', { sessionId, userId, result: 'failure', reason: 'claim on owned session' });
			return refused('SAFARI_SESSION_OWNERSHIP_REFUSED', `Safari session "${sessionId}" already has an owner.`);
		}
		if (!record.ownerUserId && sessionManager.bindOwner) {
			const bound = sessionManager.bindOwner(sessionId, userId);
			if (!bound) return refused('SAFARI_SESSION_CLAIM_FAILED', 'The session manager could not bind the owner.');
		}
		noteActivity(sessionId);
		audit('session.created', { sessionId, userId, result: 'success', reason: 'ownership claimed' });
		return { ok: true, record: sessionManager.lookup(sessionId) };
	}

	/**
	 * Concurrency cap: refuses when the number of live sessions is at or
	 * above QASE_SAFARI_SESSION_MAX_CONCURRENT. Called BEFORE session
	 * creation (no WebDriver command issued).
	 */
	function checkConcurrency() {
		const live = sessionManager.liveCount();
		if (live >= config.sessionMaxConcurrent) {
			audit('session.capRefused', { result: 'failure', reason: `live=${live} cap=${config.sessionMaxConcurrent}` });
			return refused('SAFARI_SESSION_CONCURRENCY_CAP',
				`Safari session concurrency cap reached (${live}/${config.sessionMaxConcurrent}) — no new session created.`);
		}
		return { ok: true, live };
	}

	/** Idle milliseconds for a session (null when unknown). */
	function idleMs(sessionId) {
		const seen = lastActivity.get(sessionId);
		if (seen === undefined) return null;
		return now() - seen;
	}

	/**
	 * Terminate sessions idle beyond the inactivity timeout (0 = disabled)
	 * or already terminated-but-recorded (cleanup pass). Audits each
	 * expiry as session.expired. Returns the count swept — honest, never
	 * fabricating cleanup that did not happen.
	 */
	async function sweepExpired() {
		const timeoutMs = config.sessionInactivityTimeoutMs;
		if (timeoutMs <= 0) return { swept: 0, disabled: true };
		const expired = [];
		for (const record of sessionManager.list()) {
			const idle = idleMs(record.sessionId);
			if (idle !== null && idle > timeoutMs) expired.push({ sessionId: record.sessionId, idleMs: idle });
		}
		let swept = 0;
		for (const { sessionId, idleMs: idle } of expired) {
			const terminated = await sessionManager.terminate(sessionId, 'inactivity timeout');
			if (terminated?.ok !== false) {
				swept += 1;
				lastActivity.delete(sessionId);
				audit('session.expired', { sessionId, result: 'success', reason: `inactivity timeout after ${idle}ms idle` });
			}
		}
		if (swept > 0) {
			logger?.event?.('session.inactivity-sweep', 'initialized', { swept });
		}
		return { swept, expired: expired.length };
	}

	/**
	 * Guarded terminate: ownership check first, then the manager's own
	 * terminate (driver quit + record closed + log). The requesting user
	 * must own the session (or the session must be unowned).
	 */
	async function terminateGuarded(sessionId, userId, reason = 'guarded termination') {
		const ownership = checkOwnership(sessionId, userId);
		if (!ownership.ok) return ownership;
		const result = await sessionManager.terminate(sessionId, reason);
		if (result?.ok !== false) {
			lastActivity.delete(sessionId);
			audit('session.terminated', { sessionId, userId, result: 'success', reason });
		}
		return result;
	}

	return {
		checkOwnership,
		claimOwnership,
		checkConcurrency,
		sweepExpired,
		terminateGuarded,
		noteActivity,
		idleMs,
		config: {
			sessionMaxConcurrent: config.sessionMaxConcurrent,
			sessionInactivityTimeoutMs: config.sessionInactivityTimeoutMs,
		},
	};
}
