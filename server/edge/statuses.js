/**
 * Edge DOM Intelligence Engine — statuses (PROMPT 00, ticket #24333).
 *
 * Status vocabulary required by the customer's PROMPT 00:
 * NOT_STARTED, IN_PROGRESS, COMPLETED, FAILED, BLOCKED, PARTIALLY_COMPLETED.
 *
 * The adapter-level statuses (edgeResult 'ok' set) reuse the Safari-style
 * fine-grained operational vocabulary; the initialization runner (#24335)
 * maps them onto the PROMPT 00 execution vocabulary.
 */
export const EDGE_EXECUTION_STATUSES = Object.freeze([
	'not_started',
	'in_progress',
	'completed',
	'failed',
	'blocked',
	'partially_completed',
]);

/** Fine-grained adapter statuses (Safari adapter pattern). */
export const EDGE_STATUS_DESCRIPTIONS = Object.freeze({
	initialized: 'Edge adapter constructed; no browser launched yet.',
	ready_for_next_phase: 'Real Microsoft Edge browser launched and connected.',
	edge_not_available: 'No real Microsoft Edge found (channel and executable resolution both failed).',
	launch_failed: 'Edge launch attempt failed.',
	environment_not_available: 'Edge layer disabled by configuration (QASE_EDGE_ENABLED is not "true").',
	connection_failed: 'Edge browser connection lost or timed out.',
	cleanup_failed: 'Browser shutdown or resource cleanup failed.',
	session_limit_reached: 'Edge concurrent-session limit reached (QASE_EDGE_MAX_CONCURRENT).',
	initialization_failed: 'Unexpected Edge initialization error.',
});

export const EDGE_STATUS_OK = Object.freeze(['initialized', 'ready_for_next_phase']);
