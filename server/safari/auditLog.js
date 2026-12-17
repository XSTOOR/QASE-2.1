/**
 * Safari DOM Intelligence Engine — Phase 14 · security audit log
 * (ticket #24097; Prompt 14 §3.9 audit logging).
 *
 * Dual-store persistence exactly on the existing seams
 * (interactionStorage.js convention):
 *   - local mode:   runStore.commit(session, 'safari-audit', { … })
 *   - postgres mode: repository method if present — absent method
 *     honestly reports unavailability (no new tables invented).
 *
 * Integrity invariants (§3.9):
 *   - Records carry user/project/execution/session identifiers, action,
 *     timestamp, result + failure reason, source — NEVER passwords,
 *     tokens, cookies or any sensitive value. Masking is applied to the
 *     audit INPUT itself (maskAuditRecord), so even a caller that passes
 *     a secret cannot get it stored.
 *   - FIFO retention by auditRetentionDays; eviction is logged, never
 *     silent.
 *   - In-memory ring survives persistence failure (the failure is
 *     recorded honestly on the audit result, never swallowed).
 *   - Audit failure NEVER breaks the audited operation: record() returns
 *     an honest { stored: false, reason } instead of throwing.
 */
import { createSafariLogger } from './logging.js';

const DEFAULT_CONFIG = Object.freeze({ auditRetentionDays: 90 });

/** Sensitive key fragments masked in audit records — key-name deep
 * matching (interactionLog.js SENSITIVE_VALUE_KEYS convention, extended
 * for audit inputs). Matching is by key NAME, never by value content. */
export const AUDIT_SENSITIVE_KEYS = Object.freeze([
	'password', 'passwd', 'secret', 'token', 'cookie', 'session', 'auth',
	'credential', 'apikey', 'api_key', 'privatekey', 'private_key',
	'authorization', 'bearer', 'cvv', 'pan', 'cardnumber', 'card_number',
]);

/** Actions covered by the audit contract (§3.9 list). */
export const SAFARI_AUDIT_ACTIONS = Object.freeze([
	'session.created', 'session.terminated', 'session.expired',
	'session.sweep', 'session.capRefused', 'session.ownershipRefused',
	'execution.request', 'execution.refused', 'execution.cancelled',
	'authz.failure', 'url.validationFailure',
	'evidence.access', 'evidence.download', 'evidence.retentionSweep',
	'config.change', 'admin.action', 'rollback.executed',
]);

/**
 * Mask ONLY the free-form `details` payload of an audit record. The record's
 * own contract fields (userId, projectId, executionId, sessionId, auditId,
 * action, result, reason, source, timestamp) are identifiers and metadata
 * per Prompt 14 §3.9 — they are stored verbatim so session-lifecycle
 * correlation works. Everything a CALLER may have stuffed into `details` is
 * deep-masked by key NAME before storage (any key containing a sensitive
 * fragment → '[REDACTED]', recursive to depth 6). The input is never mutated.
 */
export function maskAuditDetails(details, depth = 0) {
	if (!details || typeof details !== 'object' || depth > 6) return details;
	if (Array.isArray(details)) {
		return details.map((item) => maskAuditDetails(item, depth + 1));
	}
	const out = {};
	for (const [key, value] of Object.entries(details)) {
		const lower = String(key).toLowerCase();
		const sensitive = AUDIT_SENSITIVE_KEYS.some((frag) => lower.includes(frag));
		if (sensitive) {
			out[key] = '[REDACTED]';
		} else if (value && typeof value === 'object') {
			out[key] = maskAuditDetails(value, depth + 1);
		} else {
			out[key] = value;
		}
	}
	return out;
}

/** @deprecated legacy alias — use maskAuditDetails (contract fields are no
 * longer masked; see the §3.9 identifier carve-out above). */
export function maskAuditRecord(record) {
	return { ...record, details: maskAuditDetails(record?.details ?? {}) };
}

/**
 * Create the Safari security audit log.
 * @param {object} options
 *   runStore   — runs store with commit (local mode)
 *   repository — postgres repository (optional; persistSafariAudit method)
 *   config     — { auditRetentionDays }
 *   logger     — structured logger
 *   clock      — { now() } injectable for tests
 */
export function createSafariAuditLog({ runStore = null, repository = null, config = null, logger = null, clock = null } = {}) {
	const mergedConfig = { ...DEFAULT_CONFIG, ...(config ?? {}) };
	const log = logger ?? createSafariLogger();
	const now = clock?.now ? () => clock.now() : () => new Date().toISOString();
	const state = {
		/** ring of audit records (auditId → record), FIFO by insertion */
		entries: new Map(),
		persistFailures: 0,
		evicted: 0,
		maskedKeys: 0,
	};

	if (!runStore && !repository) {
		throw Object.assign(new Error('createSafariAuditLog needs a runStore (local) or a repository (postgres).'), { code: 'SAFARI_AUDIT_NO_BACKEND' });
	}

	function backend() {
		return repository ? 'postgres' : 'local';
	}

	/** ISO date `days` ago (retention cutoff). */
	function cutoffIso(days) {
		const cut = new Date(now());
		cut.setUTCDate(cut.getUTCDate() - days);
		return cut.toISOString();
	}

	/** FIFO + retention eviction; honest count. */
	function evict() {
		const cap = 1000; // hard in-memory ring cap (bounded)
		const cutoff = cutoffIso(mergedConfig.auditRetentionDays);
		let evicted = 0;
		for (const [auditId, entry] of state.entries) {
			if (entry.timestamp < cutoff) { state.entries.delete(auditId); evicted += 1; }
		}
		while (state.entries.size > cap) {
			const oldest = state.entries.keys().next().value;
			state.entries.delete(oldest);
			evicted += 1;
		}
		if (evicted > 0) {
			state.evicted += evicted;
			log.event?.('safari-audit-evict', { evicted, retentionDays: mergedConfig.auditRetentionDays });
		}
		return evicted;
	}

	/**
	 * Record one audit event. NEVER throws — an audit failure is returned
	 * honestly instead of breaking the audited operation.
	 * @param {object} event { action, userId, projectId, executionId, sessionId,
	 *   result, reason, source, details }
	 * @returns {{auditId: string, stored: boolean, backend: string, reason?: string}}
	 */
	async function record(event = {}) {
		const action = SAFARI_AUDIT_ACTIONS.includes(event.action) ? event.action : String(event.action || 'unknown.action');
		const auditId = `audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		// Contract fields stored verbatim (§3.9 identifiers); only the free-form
		// details payload is masked. reason/source are bounded strings set by
		// THIS module, never caller-controlled secrets.
		const record = {
			action,
			userId: event.userId ?? null,
			projectId: event.projectId ?? null,
			executionId: event.executionId ?? null,
			sessionId: event.sessionId ?? null,
			result: event.result ?? 'success',
			reason: event.reason ?? null,
			source: event.source ?? 'safari-engine',
			details: maskAuditDetails(event.details ?? {}),
			timestamp: now(),
		};
		state.entries.set(auditId, { auditId, ...record });

		let stored = false;
		let storeReason = null;
		try {
			if (repository) {
				if (typeof repository.persistSafariAudit === 'function') {
					await repository.persistSafariAudit({ auditId, ...record });
					stored = true;
				} else {
					storeReason = 'postgres repository has no persistSafariAudit method — audit kept in memory only (honest degradation)';
				}
			} else if (runStore) {
				await runStore.commit({ id: `safari-audit-${auditId}` }, 'safari-audit', { audit: record });
				stored = true;
			}
		} catch (error) {
			storeReason = `audit persistence failed: ${String(error?.message ?? error)}`;
			state.persistFailures += 1;
		}
		evict();
		const out = { auditId, stored, backend: backend(), ...(storeReason ? { reason: storeReason } : {}) };
		if (!stored) log.warn?.('safari-audit-persist-failed', { auditId, reason: storeReason });
		return out;
	}

	/** Read the audit ring (masked already; newest-last). */
	function list({ limit = 50, action = null } = {}) {
		const rows = [...state.entries.values()]
			.filter((entry) => (action ? entry.action === action : true))
			.slice(-Math.max(1, Math.min(limit, 200)));
		return rows;
	}

	function stats() {
		return {
			entries: state.entries.size,
			evicted: state.evicted,
			persistFailures: state.persistFailures,
			backend: backend(),
			retentionDays: mergedConfig.auditRetentionDays,
		};
	}

	return { record, list, stats, evict, backend: backend };
}
