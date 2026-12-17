/**
 * Safari DOM Intelligence Engine — structured logging handler
 * (Safari 00 ticket #23196; Prompt 00 Phase 09).
 *
 * Follows the redaction-safe pattern of server/qa/cdp/logging.js: every
 * Safari lifecycle event becomes a structured, log-safe record here and
 * nowhere else. URLs are origin+pathname only, sensitive keys are dropped,
 * oversized values truncated — browser secrets never reach logs.
 */
import { sanitizeErrorDetail } from '../errorSanitizer.js';

const SENSITIVE_KEY_PATTERN = /cookie|set-?cookie|authorization|auth|token|credential|password|passwd|secret|session-?storage|local-?storage|api-?key|key$|safaridriver-url/i;

/** origin + pathname only (≤300 chars) — never query strings (they may carry tokens). */
function safeUrlLabel(input) {
	try {
		const url = new URL(String(input));
		return `${url.origin}${url.pathname}`.slice(0, 300);
	} catch {
		return 'page';
	}
}

function truncate(value, max) {
	const text = String(value ?? '');
	return text.length > max ? text.slice(0, max) + '…' : text;
}

/** Deep-walks a payload and drops/scrubs sensitive keys and oversized values. */
function redact(value, { maxDepth = 4, maxString = 1000 } = {}) {
	if (value === null || value === undefined) return value;
	if (typeof value === 'string') return truncate(value, maxString);
	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value;
	if (Array.isArray(value)) return value.slice(0, 50).map(entry => redact(entry, { maxDepth: maxDepth - 1, maxString }));
	if (typeof value !== 'object' || maxDepth <= 0) return '[truncated]';
	const safe = {};
	for (const [key, entry] of Object.entries(value)) {
		if (SENSITIVE_KEY_PATTERN.test(key)) { safe[key] = '[redacted]'; continue; }
		safe[key] = redact(entry, { maxDepth: maxDepth - 1, maxString });
	}
	return safe;
}

export function safariEvent(event, fields) {
	const record = { event: `safari.${event}`, at: new Date().toISOString() };
	for (const [key, value] of Object.entries(fields ?? {})) {
		if (key === 'url') { record[key] = safeUrlLabel(value); continue; }
		if (key === 'error') { record[key] = truncate(sanitizeErrorDetail(value), 400); continue; }
		record[key] = (typeof value === 'string' && SENSITIVE_KEY_PATTERN.test(key))
			? '[redacted]'
			: redact(value);
	}
	return record;
}

/**
 * Create the Safari structured logger.
 *
 * @param {object} [options]
 * @param {(event: string, fields: object) => void} [options.sink]  Injected log sink (default: console.error JSON).
 * @param {string} [options.runId]     QASE run id for correlation.
 * @param {number} [options.ringSize]  In-memory ring buffer size for the
 *   /api/safari/logs endpoint (default 200; 0 disables buffering).
 * @returns {{ info: (event: string, fields?: object) => void, event: (name: string, status: string, extra?: object) => object, recent: (n?: number) => object[] }}
 */
export function createSafariLogger({ sink, runId, ringSize = 200 } = {}) {
	const ring = [];
	const write = (record) => {
		try {
			if (ringSize > 0) {
				ring.push(record);
				if (ring.length > ringSize) ring.splice(0, ring.length - ringSize);
			}
			(sink ?? ((r) => console.error(JSON.stringify(r))))(record);
		} catch { /* logging must never break a run */ }
	};
	return {
		info(event, fields) { write(safariEvent(event, { runId, ...fields })); },
		event(name, status, extra) {
			const record = safariEvent(name, { runId, status, ...extra });
			write(record);
			return record;
		},
		/** Most recent buffered records (already redacted by safariEvent). */
		recent(n = 100) {
			const count = Math.max(1, Math.min(Number.isFinite(n) ? n : 100, ringSize || 100));
			return ring.slice(-count);
		}
	};
}
