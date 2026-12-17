/**
 * Safari DOM load execution states (#24401 Phase 5).
 *
 * The explicit ladder the QA engine emits during browser launch and first
 * navigation, surfaced through the run's live activity feed so the UI shows
 * WHERE the run is instead of a generic "running":
 *
 *   INITIALIZING → CONNECTING → NAVIGATING → WAITING FOR PAGE →
 *   VERIFYING DOM → READY FOR INSPECTION → INSPECTING → COMPLETED
 *   (terminal alternates: FAILED / BLOCKED / TIMED OUT / PARTIALLY COMPLETED)
 *
 * Pure data — no I/O. The engine maps states to progress() lines and
 * activityLog entries; nothing here touches the persisted run status
 * vocabulary (those stay 'running' | 'done' | 'error' | …).
 */

export const LOAD_EXECUTION_STATES = Object.freeze([
	'INITIALIZING',
	'CONNECTING',
	'NAVIGATING',
	'WAITING FOR PAGE',
	'VERIFYING DOM',
	'READY FOR INSPECTION',
	'INSPECTING',
	// terminal
	'COMPLETED',
	'FAILED',
	'BLOCKED',
	'TIMED OUT',
	'PARTIALLY COMPLETED'
]);

const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED', 'BLOCKED', 'TIMED OUT', 'PARTIALLY COMPLETED']);

/** Human sentence for the live activity feed. */
const STATE_NARRATION = {
	INITIALIZING: 'Preparing the browser engine on the QASE host',
	CONNECTING: 'Launching the browser and opening a session',
	NAVIGATING: 'Loading the target URL',
	'WAITING FOR PAGE': 'Waiting for the document to commit',
	'VERIFYING DOM': 'Verifying the DOM is accessible for inspection',
	'READY FOR INSPECTION': 'The page is ready for DOM inspection',
	INSPECTING: 'Inspecting the page structure and features',
	COMPLETED: 'The page load completed',
	FAILED: 'The page load failed',
	BLOCKED: 'The page load was blocked',
	'TIMED OUT': 'The page load timed out',
	'PARTIALLY COMPLETED': 'The page load partially completed'
};

/** Map a nav-error category (#24398 taxonomy) to the terminal state. */
const CATEGORY_TO_TERMINAL = {
	ssl_certificate: 'BLOCKED',
	http_error_status: 'BLOCKED',
	dns_failure: 'BLOCKED',
	browser_launch: 'FAILED',
	browser_environment: 'FAILED',
	display_unavailable: 'FAILED',
	backend_failure: 'FAILED',
	navigation_timeout: 'TIMED OUT',
	browser_disconnected: 'FAILED',
	unexpected_redirect: 'BLOCKED',
	cross_origin_restricted: 'PARTIALLY COMPLETED',
	dom_unavailable: 'FAILED',
	unknown: 'FAILED'
};

export function isTerminalLoadState(state) {
	return TERMINAL_STATES.has(state);
}

export function narrationFor(state) {
	return STATE_NARRATION[state];
}

/** Terminal state for a navigation failure category. */
export function terminalStateForCategory(category) {
	return CATEGORY_TO_TERMINAL[category] ?? 'FAILED';
}

/**
 * Honest execution-host label (#24401): says WHERE the browser really runs.
 * engineId 'webkit' without a remote WebDriver endpoint is the engine-
 * equivalent — labeled as such, never claimed as real Safari.
 */
export function executionHostLabel({ engineId, remoteWebDriverUrl, safariEnabled } = {}) {
	if (safariEnabled && remoteWebDriverUrl) {
		let host = 'a remote Safari WebDriver host';
		try { host = `the remote Safari host (${new URL(remoteWebDriverUrl).host})`; } catch { /* keep generic */ }
		return { host, real: true };
	}
	if (engineId === 'webkit') return { host: 'the QASE host (Playwright WebKit — Safari engine-equivalent, not real Safari)', real: false };
	return { host: 'the QASE host', real: false };
}
