/**
 * DOM Intelligence Phase 10 A — request lifecycle vocabulary (§3C).
 *
 * Derives an 8-state lifecycle for network events from the EXISTING
 * browser-layer log shapes (never fabricates states — an event whose
 * lifecycle cannot be determined derives 'unknown-or-incomplete').
 */
export const REQUEST_LIFECYCLE = Object.freeze([
	'request-started',
	'request-redirected',
	'response-received',
	'request-finished',
	'request-failed',
	'request-cancelled',
	'timed-out',
	'unknown-or-incomplete',
]);

export const REQUEST_LIFECYCLE_LIST = REQUEST_LIFECYCLE;

const ABORT_RE = /abort|cancel/i;
const TIMEOUT_RE = /timeout|timed?[ _-]?out|deadline|ETIMEDOUT/i;
const TRANSPORT_RE = /failed|error|refused|reset|unreachable|drop|destroy|dns|tls|certificate|network|changed/i;

/**
 * Derives the lifecycle state of one response-shaped log entry
 * ({status, failure} — the browser layer records a failure text for
 * requestfailed events and a status for responses).
 */
export function deriveResponseLifecycle(response = {}) {
	if (response.lifecycle && REQUEST_LIFECYCLE.includes(response.lifecycle)) return response.lifecycle;
	const status = Number(response.status);
	if (Number.isInteger(status) && status >= 200 && status < 400) {
		return status >= 300 && status < 400 ? 'request-redirected' : 'request-finished';
	}
	if (Number.isInteger(status)) return 'response-received';
	return 'unknown-or-incomplete';
}

/**
 * Derives the lifecycle state of one failed-request log entry
 * ({failure, pending, pendingReason}).
 */
export function deriveFailedRequestLifecycle(entry = {}) {
	if (entry.pending === true) return 'unknown-or-incomplete';
	const failure = String(entry.failure ?? entry.error ?? '');
	if (!failure) return 'unknown-or-incomplete';
	if (TIMEOUT_RE.test(failure)) return 'timed-out';
	if (ABORT_RE.test(failure)) return 'request-cancelled';
	if (TRANSPORT_RE.test(failure)) return 'request-failed';
	return 'request-failed';
}

/**
 * Maps a collected runtime record to its lifecycle state. The passive
 * layer sees responses, failed requests, aborted requests, navigation
 * errors and slow responses — each derives honestly.
 */
export function deriveRequestLifecycle(record = {}) {
	if (record.kind === 'aborted-request') return 'request-cancelled';
	if (record.kind === 'navigation-failure') {
		const text = String(record.text ?? record.failure ?? '');
		return TIMEOUT_RE.test(text) ? 'timed-out' : 'request-failed';
	}
	if (record.kind === 'request-failed') return deriveFailedRequestLifecycle(record);
	if (record.kind === 'response-failure' || record.kind === 'slow-response') {
		return deriveResponseLifecycle(record);
	}
	if (record.kind === 'console-error' || record.kind === 'console-warning'
		|| record.kind === 'runtime-exception' || record.kind === 'unhandled-rejection') {
		return null; // not a request event
	}
	return 'unknown-or-incomplete';
}

export function isRequestLifecycle(value) {
	return REQUEST_LIFECYCLE.includes(value);
}
