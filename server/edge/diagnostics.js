/**
 * Edge DOM Intelligence Engine — structured diagnostics logger (PHASE 02,
 * ticket #24434/#24435; Prompt 02 §11).
 *
 * Diagnostic categories (fixed vocabulary):
 *   BROWSER_DISCOVERY · BROWSER_LAUNCH · BROWSER_CONNECTION ·
 *   SESSION_INITIALIZATION · PAGE_CREATION · CDP_INITIALIZATION ·
 *   HEALTH_CHECK · SESSION_CLEANUP
 *
 * REUSE: wraps createOperationalLogger (server/operationalLogger.js) with
 * component 'edge' and a category-tagged event surface. The operational
 * logger's SAFE_FIELDS whitelist already drops unknown fields — the
 * secret-masking guarantee is inherited, and the wrapper additionally
 * refuses cookie/storageState/Authorization-shaped payloads (defense in
 * depth: never log secrets, cookies, or storage states).
 */
import { createOperationalLogger } from '../operationalLogger.js';

export const EDGE_DIAGNOSTICS_VERSION = '1.0.0';

export const EDGE_DIAGNOSTIC_CATEGORIES = Object.freeze([
	'BROWSER_DISCOVERY',
	'BROWSER_LAUNCH',
	'BROWSER_CONNECTION',
	'SESSION_INITIALIZATION',
	'PAGE_CREATION',
	'CDP_INITIALIZATION',
	'HEALTH_CHECK',
	'SESSION_CLEANUP',
]);

/** Field names that must never reach a log line (defense in depth). */
const FORBIDDEN_FIELDS = new Set([
	'cookies', 'storageState', 'localStorage', 'sessionStorage', 'authorization',
	'apiKey', 'api_key', 'password', 'token', 'secret', 'setCookie', 'credentials',
]);

function sanitizeFields(fields) {
	if (!fields || typeof fields !== 'object') return {};
	const safe = {};
	for (const [key, value] of Object.entries(fields)) {
		if (FORBIDDEN_FIELDS.has(key)) {
			safe[key] = '[redacted-by-category]';
			continue;
		}
		if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
			// One level of nesting, recursively sanitized.
			const nested = sanitizeFields(value);
			if (Object.keys(nested).some(k => String(nested[k]).includes('[redacted-by-category]'))) {
				safe[key] = nested;
				continue;
			}
			safe[key] = nested;
			continue;
		}
		safe[key] = value;
	}
	return safe;
}

/**
 * @param {object} [options]
 * @param {object} [options.logger] existing operational logger (defaults to a fresh one, component 'edge').
 * @param {string} [options.sessionId] correlation id attached to every line.
 */
export function createEdgeDiagnostics(options = {}) {
	const logger = options.logger ?? createOperationalLogger({ component: 'edge' });
	const sessionId = options.sessionId ?? null;

	// Operational-logger event names are ^[a-z][a-z0-9.-]*$ — normalize the
	// caller's snake/dotted names to that shape (never throws).
	function toEventName(name) {
		const normalized = String(name ?? '')
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9.-]+/g, '.')
			.replace(/^\.+|\.+$/g, '')
			.slice(0, 96);
		return normalized || 'edge.diagnostics.event';
	}

	/** Category-tagged diagnostic event (never throws). */
	function event(category, name, fields = {}) {
		if (!EDGE_DIAGNOSTIC_CATEGORIES.includes(category)) {
			// Unknown category: log the event under BROWSER_CONNECTION with a
			// named warning — never silently drop the diagnostic.
			try {
				logger.info?.('edge.diagnostics.unknown-category', {
					category: String(category).slice(0, 60),
					event: String(name).slice(0, 120),
				});
			} catch { /* logging must never break the caller */ }
			category = 'BROWSER_CONNECTION';
		}
		try {
			logger.info?.(toEventName(name), { category, ...(sessionId ? { sessionId } : {}), ...sanitizeFields(fields) });
		} catch { /* never break the caller */ }
	}

	/** Category-tagged error (never throws). */
	function error(category, name, fields = {}) {
		if (!EDGE_DIAGNOSTIC_CATEGORIES.includes(category)) category = 'BROWSER_CONNECTION';
		try {
			logger.error?.(toEventName(name), { category, ...(sessionId ? { sessionId } : {}), ...sanitizeFields(fields) });
		} catch { /* never break the caller */ }
	}

	return {
		version: EDGE_DIAGNOSTICS_VERSION,
		categories: EDGE_DIAGNOSTIC_CATEGORIES,
		event,
		error,
	};
}
