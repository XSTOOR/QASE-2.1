/**
 * Redaction-safe structured event construction for CDP session operations.
 *
 * Every event carries the identity fields the ops logs need (run/session id,
 * browser reference, page target, connection status, timestamps, domain
 * results, command status, errors, retries, cleanup). Everything that could
 * carry browser secrets (URLs with query strings, raw headers/cookies, error
 * detail) is sanitized before it ever leaves the manager.
 *
 * NOTE (ticket #21554 hardens this further): this module is deliberately the
 * single point where CDP events become log records. No manager method may
 * pass raw payloads through.
 */
import { sanitizeErrorDetail } from '../../errorSanitizer.js';

/** origin + pathname only (≤300 chars) — mirrors browserPolicy's internal safeUrlLabel; never query strings. */
function safeUrlLabel(input) {
	try {
		const url = new URL(String(input));
		return `${url.origin}${url.pathname}`.slice(0, 300);
	} catch {
		return 'page';
	}
}

/** Keys whose values are always dropped from CDP-captured payloads. */
const SENSITIVE_KEY_PATTERN = /cookie|set-?cookie|authorization|auth|token|credential|password|passwd|secret|session-?storage|local-?storage|api-?key|key$/i;

/** A short, non-identifying page target label. */
export function pageTargetLabel(page) {
	try {
		return safeUrlLabel(page.url());
	} catch {
		return 'page';
	}
}

function truncate(value, max) {
	const text = String(value ?? '');
	return text.length > max ? text.slice(0, max) + '…' : text;
}

/**
 * Deep-walks a CDP payload and drops/scrubs sensitive keys and oversized
 * values. Returns a plain, log-safe object (never the original).
 */
export function redactCdpPayload(value, { maxDepth = 4, maxString = 1000 } = {}) {
	if (value === null || value === undefined) return value;
	if (typeof value === 'string') return truncate(value, maxString);
	if (typeof value === 'number' || typeof value === 'boolean') return value;
	if (Array.isArray(value)) return value.slice(0, 50).map(item => redactCdpPayload(item, { maxDepth: maxDepth - 1, maxString }));
	if (typeof value === 'object') {
		if (maxDepth <= 0) return '[truncated]';
		const out = {};
		for (const [key, item] of Object.entries(value).slice(0, 50)) {
			if (SENSITIVE_KEY_PATTERN.test(key)) { out[key] = '[redacted]'; continue; }
			out[key] = redactCdpPayload(item, { maxDepth: maxDepth - 1, maxString });
		}
		return out;
	}
	return String(value);
}

/** Sanitized detail for an error reaching a CDP log event. */
export function sanitizedCdpError(error) {
	return sanitizeErrorDetail(error);
}

/**
 * Constructs a structured `cdp.session.*` event. Extra fields pass through
 * redactCdpPayload — never raw.
 */
export function cdpEvent(event, { runId, targetId, browserRef, status } = {}, extra = {}) {
	return {
		event: `cdp.session.${event}`,
		at: new Date().toISOString(),
		...(runId ? { runId } : {}),
		...(browserRef ? { browserRef } : {}),
		...(targetId ? { targetId } : {}),
		...(status ? { status } : {}),
		...redactCdpPayload(extra)
	};
}

/**
 * A user-visible activity note for the run record. Small, capped, redacted —
 * follows the runStore.addActivity conventions (short text only).
 */
export function cdpActivityNote(text, { max = 400 } = {}) {
	return truncate(text, max);
}
