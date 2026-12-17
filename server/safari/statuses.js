/**
 * Safari DOM Intelligence Engine — honest execution status vocabulary
 * (Safari 00 ticket #23194; Prompt 00 Phase 09).
 *
 * Every Safari lifecycle result carries exactly one of these statuses, in
 * plain language, so nothing is silently skipped or falsely reported as
 * successful. This follows the repo convention for frozen vocabularies
 * (cf. server/qa/dom/orchestrator.js DOM_MODULE_STATUSES,
 * server/dom/inspection.js INSPECTION_STATUS).
 *
 * Statuses (Prompt 00 Phase 09 list):
 *   initialized                 — the adapter object exists; nothing attempted yet
 *   environment_not_available   — the host OS/platform cannot run Safari (e.g. Linux; safaridriver needs macOS)
 *   browser_not_installed       — the platform could host Safari but the browser is not installed
 *   webdriver_not_available     — no usable W3C WebDriver endpoint (local safaridriver or configured remote URL)
 *   connection_failed           — the WebDriver endpoint was reachable in config but the session could not be established
 *   capability_unsupported      — the requested operation is not supported by Safari's automation capabilities
 *   partially_supported         — the operation ran with documented limitations (limitation + alternative recorded)
 *   ready_for_next_phase        — initialization succeeded and capability detection completed
 *   initialization_failed       — an unexpected error occurred during initialization
 */

/** The honest status vocabulary — everything a Safari lifecycle result can be. */
export const SAFARI_EXECUTION_STATUSES = Object.freeze([
	'initialized',
	'environment_not_available',
	'browser_not_installed',
	'webdriver_not_available',
	'connection_failed',
	'capability_unsupported',
	'partially_supported',
	'ready_for_next_phase',
	'initialization_failed'
]);

const STATUS_SET = new Set(SAFARI_EXECUTION_STATUSES);

/** Human-readable description per status (for logs, reports and API payloads). */
export const SAFARI_STATUS_DESCRIPTIONS = Object.freeze(Object.fromEntries(
	SAFARI_EXECUTION_STATUSES.map(status => [
		status,
		({
			'initialized': 'Safari adapter created; no environment or WebDriver interaction attempted yet.',
			'environment_not_available': 'The host environment cannot run real Safari automation (safaridriver requires macOS); no remote macOS endpoint is configured.',
			'browser_not_installed': 'The platform could host Safari but the browser is not installed.',
			'webdriver_not_available': 'No usable W3C WebDriver endpoint: neither a local safaridriver nor a configured remote endpoint is available.',
			'connection_failed': 'A WebDriver endpoint was configured but the session could not be established within the timeout.',
			'capability_unsupported': 'The requested operation is not supported by the available Safari automation capabilities.',
			'partially_supported': 'The operation completed with documented limitations; a limitation record and supported alternative were recorded.',
			'ready_for_next_phase': 'Initialization and capability detection completed successfully on a real Safari endpoint.',
			'initialization_failed': 'An unexpected error occurred during Safari initialization; see the reason field.'
		})[status]
	])
));

/** Terminal statuses — a lifecycle in one of these states does not retry automatically. */
export const TERMINAL_SAFARI_STATUSES = Object.freeze([
	'environment_not_available',
	'browser_not_installed',
	'capability_unsupported',
	'initialization_failed'
]);

const TERMINAL_SET = new Set(TERMINAL_SAFARI_STATUSES);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSafariExecutionStatus(value) {
	return typeof value === 'string' && STATUS_SET.has(value);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTerminalSafariStatus(value) {
	return typeof value === 'string' && TERMINAL_SET.has(value);
}

/**
 * Guard: throws TypeError for anything outside the vocabulary. Used by the
 * contract validators in contracts.js so malformed records are rejected with
 * a specific error rather than persisted.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function assertSafariExecutionStatus(value) {
	if (!isSafariExecutionStatus(value)) {
		throw new TypeError(`Invalid Safari execution status: ${JSON.stringify(value)}. Expected one of: ${SAFARI_EXECUTION_STATUSES.join(', ')}.`);
	}
	return value;
}
