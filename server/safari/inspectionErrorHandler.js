/**
 * Safari DOM Intelligence Engine — Phase 04 · Centralized inspection error
 * handler (ticket #23656, §2 of 3).
 *
 * Maps every inspection failure to the §9 error contract:
 *   { errorType, description, affectedFrameId, affectedDocumentId,
 *     timestamp, inspectionStatus, recommendedAction }
 * Browser security restrictions are recorded as RESTRICTIONS, never as
 * application bugs (per the prompt's security rules).
 *
 * HONESTY: unit tests run against LABELED FAKES. Live Safari validation
 * deferred (deviation authorized 2026-12-08).
 */

export const INSPECTION_ERROR_TYPE = Object.freeze({
	CLOSED_SHADOW_DOM: 'closed-shadow-dom',
	CROSS_ORIGIN_FRAME: 'cross-origin-frame',
	FRAME_NOT_LOADED: 'frame-not-loaded',
	FRAME_REMOVED: 'frame-removed',
	STALE_FRAME_REFERENCE: 'stale-frame-reference',
	NAVIGATION_TIMEOUT: 'navigation-timeout',
	UNEXPECTED_REDIRECT: 'unexpected-redirect',
	FRAME_SWITCH_FAILURE: 'frame-switch-failure',
	DOM_MODIFIED: 'dom-modified',
	UNSUPPORTED_CAPABILITY: 'unsupported-capability',
	EXTRACTION_FAILURE: 'extraction-failure',
	FACADE_FAILURE: 'facade-failure',
});

/** §9 error table — recommended handling action per type. */
const RECOMMENDED_ACTIONS = Object.freeze({
	[INSPECTION_ERROR_TYPE.CLOSED_SHADOW_DOM]: 'Report the inaccessible boundary; do not attempt to access closed shadow internals.',
	[INSPECTION_ERROR_TYPE.CROSS_ORIGIN_FRAME]: 'Record the browser security restriction; do not bypass the same-origin policy.',
	[INSPECTION_ERROR_TYPE.FRAME_NOT_LOADED]: 'Record the loading status; retry once after the frame-load timeout if the run allows.',
	[INSPECTION_ERROR_TYPE.FRAME_REMOVED]: 'Report the detached frame; exclude it from the current run results.',
	[INSPECTION_ERROR_TYPE.STALE_FRAME_REFERENCE]: 'Reacquire the frame reference and retry once (bounded); then record the failure.',
	[INSPECTION_ERROR_TYPE.NAVIGATION_TIMEOUT]: 'Report the timeout; check whether the target URL is reachable from this session.',
	[INSPECTION_ERROR_TYPE.UNEXPECTED_REDIRECT]: 'Record original and final URLs; verify the redirect is expected by the application.',
	[INSPECTION_ERROR_TYPE.FRAME_SWITCH_FAILURE]: 'Capture the error and continue inspecting the remaining frames.',
	[INSPECTION_ERROR_TYPE.DOM_MODIFIED]: 'Refresh the affected inspection data on the next observation.',
	[INSPECTION_ERROR_TYPE.UNSUPPORTED_CAPABILITY]: 'Report the unsupported capability; do not substitute an unreliable workaround.',
	[INSPECTION_ERROR_TYPE.EXTRACTION_FAILURE]: 'Record the per-record failure; keep the partially inspected document results.',
	[INSPECTION_ERROR_TYPE.FACADE_FAILURE]: 'Propagate the facade-level status verbatim; check the WebDriver session health.',
});

/** Which error types are browser restrictions (NOT application bugs). */
const RESTRICTION_TYPES = new Set([
	INSPECTION_ERROR_TYPE.CLOSED_SHADOW_DOM,
	INSPECTION_ERROR_TYPE.CROSS_ORIGIN_FRAME,
	INSPECTION_ERROR_TYPE.UNSUPPORTED_CAPABILITY,
]);

const MAX_DESCRIPTION = 500;

/**
 * Creates a structured error record. NEVER classifies a browser security
 * restriction as an application bug.
 */
export function createInspectionError({
	errorType, description, affectedFrameId = null, affectedDocumentId = null,
	inspectionStatus, timestamp = new Date().toISOString(), extra = {}
} = {}) {
	if (!Object.values(INSPECTION_ERROR_TYPE).includes(errorType)) {
		throw new TypeError(`createInspectionError: unknown errorType ${JSON.stringify(errorType)}`);
	}
	return Object.freeze({
		errorType,
		description: String(description ?? '').slice(0, MAX_DESCRIPTION),
		affectedFrameId,
		affectedDocumentId,
		timestamp,
		inspectionStatus,
		recommendedAction: RECOMMENDED_ACTIONS[errorType],
		isBrowserRestriction: RESTRICTION_TYPES.has(errorType),
		isApplicationBug: false,
		...extra
	});
}

/**
 * Classifies an arbitrary caught error / failure result into an inspection
 * error record by its shape and message (defensive: unknown shapes map to
 * extraction-failure with the verbatim description — never invented).
 */
export function classifyInspectionError(error, { affectedFrameId = null, affectedDocumentId = null, inspectionStatus } = {}) {
	if (!error) return null;
	const message = String(error.message ?? error.reason ?? error).slice(0, MAX_DESCRIPTION);
	let errorType = INSPECTION_ERROR_TYPE.EXTRACTION_FAILURE;
	if (/no such frame/i.test(message)) errorType = INSPECTION_ERROR_TYPE.FRAME_SWITCH_FAILURE;
	else if (/stale element/i.test(message)) errorType = INSPECTION_ERROR_TYPE.STALE_FRAME_REFERENCE;
	else if (/timed out.*(frame|switch)/i.test(message)) errorType = INSPECTION_ERROR_TYPE.NAVIGATION_TIMEOUT;
	else if (/cross-origin/i.test(message)) errorType = INSPECTION_ERROR_TYPE.CROSS_ORIGIN_FRAME;
	else if (/closed shadow/i.test(message)) errorType = INSPECTION_ERROR_TYPE.CLOSED_SHADOW_DOM;
	else if (/frame.*(removed|detached)/i.test(message)) errorType = INSPECTION_ERROR_TYPE.FRAME_REMOVED;
	else if (/frame.*not.*(load|loaded)/i.test(message)) errorType = INSPECTION_ERROR_TYPE.FRAME_NOT_LOADED;
	return createInspectionError({
		errorType,
		description: message,
		affectedFrameId,
		affectedDocumentId,
		inspectionStatus: inspectionStatus ?? String(error.status ?? 'partially completed')
	});
}
