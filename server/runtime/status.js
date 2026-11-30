/**
 * Runtime diagnostics status model (DOM Intelligence Engine Phase 9,
 * ticket #22033). Honest statuses follow the established convention
 * ('partially completed' WITH SPACE), aggregated like dynamic/status.js.
 */

export const RUNTIME_VERSION = '1.0.0';

export const RUNTIME_STATUS = Object.freeze({
	COMPLETED: 'completed',
	PARTIAL: 'partially completed',
	FAILED: 'failed',
	SKIPPED: 'skipped',
});

/** Classifications a runtime diagnostic record can carry. */
export const RUNTIME_CLASSES = Object.freeze({
	REQUEST_FAILED_SERVER: 'request-failed (server)',
	REQUEST_FAILED_CLIENT: 'request-failed (client)',
	SLOW_RESPONSE: 'slow-response',
	CONSOLE_ERROR: 'console-error',
	CONSOLE_WARNING: 'console-warning',
	RUNTIME_EXCEPTION: 'runtime-exception',
	RESOURCE_LOAD_FAILED: 'resource-load-failed',
	NAVIGATION_FAILED: 'navigation-failed',
	NO_DOM_UPDATE: 'no-dom-update-after-response',
	UNCORRELATED_ERROR: 'uncorrelated-error',
});

/** Record severities — informational records never become findings. */
export const RUNTIME_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

/**
 * Aggregates per-source statuses into one honest engine status.
 * failed wins; else any partial → partial; else any skipped-only → skipped;
 * else completed (empty inputs are 'completed' — an event-less page is a
 * completed observation, not a failure).
 */
export function aggregateRuntimeStatus(statuses) {
	const list = (Array.isArray(statuses) ? statuses : []).filter(Boolean);
	if (list.includes(RUNTIME_STATUS.FAILED)) return RUNTIME_STATUS.FAILED;
	if (list.some(s => s === RUNTIME_STATUS.PARTIAL)) return RUNTIME_STATUS.PARTIAL;
	if (list.length > 0 && list.every(s => s === RUNTIME_STATUS.SKIPPED)) return RUNTIME_STATUS.SKIPPED;
	if (list.length === 0) return RUNTIME_STATUS.COMPLETED;
	return RUNTIME_STATUS.COMPLETED;
}

/** Creates the honest report skeleton; finalize() stamps completion. */
export function createRuntimeReport({ startedAt = new Date().toISOString() } = {}) {
	const report = {
		version: RUNTIME_VERSION,
		status: RUNTIME_STATUS.COMPLETED,
		startedAt,
		completedAt: null,
		reasons: [],
		pageUrl: null,
		summary: {
			events: 0,
			requests: 0,
			failedRequests: 0,
			consoleErrors: 0,
			consoleWarnings: 0,
			runtimeExceptions: 0,
			slowResponses: 0,
			correlations: 0,
			informational: 0,
			findings: 0,
			diagnostics: 0,
		},
		records: [],
		correlations: [],
		findings: [],
	};
	const finalize = () => {
		report.completedAt = new Date().toISOString();
		report.summary.diagnostics = report.records.length;
		return report;
	};
	return { report, finalize };
}
