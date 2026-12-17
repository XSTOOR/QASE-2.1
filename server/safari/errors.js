/**
 * Safari DOM Intelligence Engine — structured error handler
 * (Safari 00 ticket #23196; Prompt 00 Phase 09).
 *
 * Maps every Safari failure to an honest execution status with a reason.
 * Adapters never throw raw errors at callers and never swallow failures:
 * every error becomes a SafariAdapterResult with a status from the
 * vocabulary (server/safari/statuses.js).
 */
import { SAFARI_STATUS_DESCRIPTIONS } from './statuses.js';

/** Error classes the Safari layer throws internally — always converted to results at the boundary. */
export class SafariError extends Error {
	/**
	 * @param {string} status   One of SAFARI_EXECUTION_STATUSES.
	 * @param {string} reason   Human-readable, non-sensitive explanation.
	 * @param {object} [details] Extra structured, already-redacted context.
	 */
	constructor(status, reason, details = {}) {
		super(reason);
		this.name = 'SafariError';
		this.status = status;
		this.reason = reason;
		this.details = details;
	}
}

/**
 * Structured result envelope: { ok, status, reason?, data? }.
 * Failure statuses always carry a reason — errors are never hidden.
 */
export function safariResult(status, { reason, data } = {}) {
	const ok = ['initialized', 'ready_for_next_phase', 'partially_supported'].includes(status);
	if (!ok && (reason === undefined || reason === null || reason === '')) {
		// Internal guard: a failure result without a reason is a bug — refuse to hide it.
		throw new Error(`safariResult: failure status "${status}" requires a reason.`);
	}
	return { ok, status, reason: reason ?? undefined, data };
}

/**
 * Convert any thrown error / rejected promise into an honest Safari result.
 * Environment-shaped errors map to environment statuses; WebDriver-shaped
 * errors to connection statuses; everything else to initialization_failed
 * (unexpected) with the sanitized message as the reason.
 */
export function safariErrorToResult(error, { defaultStatus = 'initialization_failed' } = {}) {
	if (error instanceof SafariError) {
		return safariResult(error.status, { reason: error.reason, data: error.details });
	}
	const message = String(error?.message ?? error ?? 'unknown error');
	const lower = message.toLowerCase();
	if (lower.includes('econnrefused') || lower.includes('timed out') || lower.includes('timeout') || lower.includes('socket hang up') || lower.includes('fetch failed')) {
		return safariResult('connection_failed', { reason: `Safari WebDriver endpoint unreachable: ${message}` });
	}
	if (lower.includes('session not found') || lower.includes('invalid session id') || lower.includes('no such session')) {
		return safariResult('connection_failed', { reason: `Safari WebDriver session lost: ${message}` });
	}
	return safariResult(defaultStatus, { reason: `Unexpected Safari error: ${message}` });
}

/** The full error-mapping table, exported for tests and documentation. */
export const SAFARI_ERROR_STATUS_MAP = Object.freeze(Object.fromEntries(
	Object.entries(SAFARI_STATUS_DESCRIPTIONS).map(([status, description]) => [status, description])
));
