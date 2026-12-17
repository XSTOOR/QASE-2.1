/**
 * Edge DOM Intelligence Engine — structured error handler
 * (PROMPT 00, ticket #24333; mirrors server/safari/errors.js).
 *
 * Maps every Edge failure to an honest execution status with a reason.
 * Adapters never throw raw errors at callers and never swallow failures.
 */
import { EDGE_STATUS_DESCRIPTIONS } from './statuses.js';

/** Error class the Edge layer throws internally — converted to results at the boundary. */
export class EdgeError extends Error {
	/**
	 * @param {string} status   One of EDGE_STATUS_DESCRIPTIONS keys.
	 * @param {string} reason   Human-readable, non-sensitive explanation.
	 * @param {object} [details] Extra structured, already-redacted context.
	 */
	constructor(status, reason, details = {}) {
		super(reason);
		this.name = 'EdgeError';
		this.status = status;
		this.reason = reason;
		this.details = details;
	}
}

/** Structured result envelope: { ok, status, reason?, data? }. Failures always carry a reason. */
export function edgeResult(status, { reason, data } = {}) {
	const ok = ['initialized', 'ready_for_next_phase'].includes(status);
	if (!ok && (reason === undefined || reason === null || reason === '')) {
		// Internal guard: a failure result without a reason is a bug — refuse to hide it.
		throw new Error(`edgeResult: failure status "${status}" requires a reason.`);
	}
	return { ok, status, reason: reason ?? undefined, data };
}

/**
 * Convert any thrown error / rejected promise into an honest Edge result.
 * Launch/connection shapes map to their statuses; everything else is
 * initialization_failed with the sanitized message as the reason.
 */
export function edgeErrorToResult(error, { defaultStatus = 'initialization_failed' } = {}) {
	if (error instanceof EdgeError) {
		return edgeResult(error.status, { reason: error.reason, data: error.details });
	}
	const message = String(error?.message ?? error ?? 'unknown error');
	const lower = message.toLowerCase();
	if (lower.includes('econnrefused') || lower.includes('timed out') || lower.includes('timeout') || lower.includes('socket hang up') || lower.includes('fetch failed')) {
		return edgeResult('connection_failed', { reason: `Edge browser connection unreachable: ${message}` });
	}
	if (lower.includes('executable doesn\'t exist') || lower.includes('browserchannel') || lower.includes('channel') && lower.includes('not')) {
		// Playwright channel resolution failure — surfaced by launchResolver as edge_not_available,
		// kept here for defense in depth.
		return edgeResult('edge_not_available', { reason: `Microsoft Edge channel/executable not found: ${message}` });
	}
	return edgeResult(defaultStatus, { reason: `Unexpected Edge error: ${message}` });
}

/** The full error-mapping table, exported for tests and documentation. */
export const EDGE_ERROR_STATUS_MAP = Object.freeze(
	Object.fromEntries(Object.entries(EDGE_STATUS_DESCRIPTIONS).map(([status, description]) => [status, description]))
);
