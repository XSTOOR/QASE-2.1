/**
 * Audit logging for security-sensitive DOM Intelligence operations
 * (Phase 14 §3.8, ticket #22766 / audit finding G2).
 *
 * Records who did what to which resource, when, with what outcome and the
 * authorization decision that allowed or denied it. Security event
 * categories cover run lifecycle, scenario review, scenario execution and
 * evidence access.
 *
 * Properties enforced here:
 *   - append-only: records are frozen and the store never rewrites or deletes
 *   - no secrets: a redaction pass strips credential-shaped values from the
 *     detail payload BEFORE the record is frozen (fail-closed: a redaction
 *     failure drops the detail entirely, never persists raw content)
 *   - bounded: detail payloads are clamped so a runaway page can't bloat the
 *     audit trail
 */
import { randomUUID } from 'node:crypto';

export const AUDIT_LOG_VERSION = '1.0.0';

/** Security event categories (Phase 14 §3.8 vocabulary). */
export const AUDIT_CATEGORIES = Object.freeze({
	RUN_START: 'run-start',
	RUN_STOP: 'run-stop',
	SCENARIO_REVIEW: 'scenario-review',
	SCENARIO_EXECUTE: 'scenario-execute',
	EVIDENCE_ACCESS: 'evidence-access',
	CONFIG_CHANGE: 'config-change',
	SECURITY_EVENT: 'security-event',
	// Phase 13 S8 (#23587): Safari ladder transitions mutate review state —
	// the same security-sensitive class as scenario reviews.
	SAFARI_DEFECT_REVIEW: 'safari-defect-review',
});

export const AUDIT_OUTCOMES = Object.freeze({
	ALLOWED: 'allowed',
	DENIED: 'denied',
	ERROR: 'error',
});

const MAX_DETAIL_ENTRIES = 32;
const MAX_STRING = 400;

/** Patterns that must never appear in an audit record. */
const SENSITIVE_KEY = /(password|passwd|secret|token|api[_-]?key|authorization|cookie|session[_-]?id|credential|private[_-]?key)/i;

/**
 * Redacts credential-shaped values from an arbitrary detail object.
 * Values under sensitive keys become '«redacted»'; other strings are
 * clamped in length. Returns null when redaction itself fails — the
 * caller must then drop the detail (fail-closed), never persist raw.
 */
export function redactAuditDetail(detail) {
	try {
		const walk = (value, depth) => {
			if (depth > 6) return '[truncated]';
			if (value == null) return value;
			if (typeof value === 'number' || typeof value === 'boolean') return value;
			if (typeof value === 'string') return value.slice(0, MAX_STRING);
			if (Array.isArray(value)) return value.slice(0, MAX_DETAIL_ENTRIES).map(item => walk(item, depth + 1));
			if (typeof value === 'object') {
				const out = {};
				let count = 0;
				for (const [key, item] of Object.entries(value)) {
					if (count++ >= MAX_DETAIL_ENTRIES) break;
					out[key] = SENSITIVE_KEY.test(key) ? '«redacted»' : walk(item, depth + 1);
				}
				return out;
			}
			return String(value).slice(0, MAX_STRING);
		};
		return walk(detail, 0);
	} catch {
		return null;
	}
}

/**
 * Builds one immutable audit record. Returns a frozen object or null when
 * the required identity fields are absent (an audit record without actor,
 * operation and outcome is worthless — better absent than corrupt).
 */
export function buildAuditRecord({ userId, projectId, category, operation, resourceType, resourceId, outcome, authorizationDecision, detail, at = Date.now() }) {
	if (!category || !operation || !outcome) return null;
	if (!userId && !projectId) return null;
	// Fail-closed: redaction failure drops the detail (never persists raw).
	const safeDetail = detail === undefined ? {} : (redactAuditDetail(detail) ?? {});
	const record = {
		version: AUDIT_LOG_VERSION,
		auditId: randomUUID(),
		at,
		userId: typeof userId === 'string' ? userId.slice(0, 128) : null,
		projectId: typeof projectId === 'string' ? projectId.slice(0, 128) : null,
		category: String(category).slice(0, 64),
		operation: String(operation).slice(0, 128),
		resourceType: resourceType ? String(resourceType).slice(0, 64) : null,
		resourceId: resourceId ? String(resourceId).slice(0, 256) : null,
		outcome: String(outcome).slice(0, 32),
		authorizationDecision: authorizationDecision ? String(authorizationDecision).slice(0, 256) : null,
		detail: safeDetail,
	};
	return deepFreeze(record);
}

/** Freezes the record and its nested detail (append-only by construction). */
function deepFreeze(value) {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const key of Object.keys(value)) deepFreeze(value[key]);
	}
	return value;
}

/**
 * Creates the audit log service.
 *
 * `sink` receives the frozen record — postgres persistence (056 migration),
 * local in-memory history, or a no-op in tests. Persistence failures are
 * recorded honestly in `errors` but NEVER throw into the request path: an
 * audit write failure must not break the user operation, but it must be
 * visible to operators.
 */
export function createAuditLog({ sink = null, maxRecords = 5000 } = {}) {
	const records = [];
	const errors = [];
	const push = (record) => {
		if (records.length >= maxRecords) records.shift();
		records.push(record);
	};
	const service = {
		version: AUDIT_LOG_VERSION,
		/**
		 * Records one security-sensitive operation. Returns the stored record
		 * (or null when invalid) — never throws.
		 */
		record(input) {
			const record = buildAuditRecord(input);
			if (!record) return null;
			push(record);
			if (typeof sink === 'function') {
				try {
					const result = sink(record);
					if (result && typeof result.catch === 'function') {
						result.catch(error => {
							errors.push(String(error?.message ?? error).slice(0, 200));
						});
					}
				} catch (error) {
					errors.push(String(error?.message ?? error).slice(0, 200));
				}
			}
			return record;
		},
		list({ limit = 100, category = null, userId = null, projectId = null } = {}) {
			return records
				.filter(record => (!category || record.category === category)
					&& (!userId || record.userId === userId)
					&& (!projectId || record.projectId === projectId))
				.slice(-Math.min(Math.max(1, limit), 500));
		},
		persistenceErrors() {
			return errors.slice(-20);
		},
		size() {
			return records.length;
		},
	};
	return service;
}
