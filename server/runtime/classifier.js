/**
 * Runtime diagnostics classification (DOM Intelligence Engine Phase 9, #22033).
 *
 * NOT every failed request is a bug: 4xx on optional sub-resources
 * (images/scripts/styles), user-aborted requests, and blocked-by-client
 * noise are informational records. Only user-impact patterns produce
 * finding candidates: a failed/slow request for a main document or XHR/fetch
 * tied to an interaction, or a missing DOM update after a successful
 * response to an interactive action.
 */
import { RUNTIME_CLASSES } from './status.js';

/** Resource types whose 4xx failures are expected/optional. */
const OPTIONAL_RESOURCE_TYPES = ['image', 'media', 'font', 'stylesheet', 'script'];
/** Sub-resource types that DO carry user impact when they fail. */
const IMPACTFUL_RESOURCE_TYPES = ['document', 'xhr', 'fetch'];

const DEFAULT_THRESHOLDS = {
	slowResponseMs: 1500,
};

/**
 * Classifies a response record (from collector responses list).
 * Returns { class, severity, informational } or null when the response is
 * uninteresting (2xx/3xx fast responses).
 */
export function classifyResponse(response, thresholds = {}) {
	const effective = { ...DEFAULT_THRESHOLDS, ...thresholds };
	if (!response || typeof response.status !== 'number') return null;
	const { status, resourceType } = response;
	if (status >= 200 && status < 400) return null; // fine (slowness handled by correlate)
	if (status >= 500) {
		return { class: RUNTIME_CLASSES.REQUEST_FAILED_SERVER, severity: 'medium', informational: false, resourceType };
	}
	if (status >= 400) {
		const optional = OPTIONAL_RESOURCE_TYPES.includes(resourceType);
		// 401/403/422 are expected outcomes in negative, authorization and
		// validation test scenarios — informational unless an impact
		// correlation proves otherwise (Phase 10 §12 false-positive rule).
		const expectedNegative = status === 401 || status === 403 || status === 422;
		return {
			class: RUNTIME_CLASSES.REQUEST_FAILED_CLIENT,
			severity: optional ? 'info' : 'low',
			informational: optional || expectedNegative,
			resourceType,
		};
	}
	return null;
}

/**
 * Classifies a failed-request record (network-level failure, no status).
 * Aborted requests are informational (user stop / navigation away).
 */
export function classifyFailedRequest(record) {
	if (!record) return null;
	if (record.aborted) {
		return { class: RUNTIME_CLASSES.REQUEST_FAILED_CLIENT, severity: 'info', informational: true, resourceType: record.resourceType };
	}
	const impactful = IMPACTFUL_RESOURCE_TYPES.includes(record.resourceType);
	return {
		class: RUNTIME_CLASSES.RESOURCE_LOAD_FAILED,
		severity: impactful ? 'medium' : 'info',
		informational: !impactful,
		resourceType: record.resourceType,
	};
}

/**
 * Builds a finding candidate for a user-impact diagnostic. Only called by
 * the engine for non-informational records — this module never decides
 * "bug" alone; the engine requires an interaction correlation (via
 * correlate.js) before a candidate is emitted.
 */
export function toFindingCandidate({ record, correlatedWith }) {
	if (!record || record.informational !== false) return null;
	return {
		category: 'runtime',
		severity: record.severity ?? 'medium',
		title: `${record.class}: ${record.url ?? 'unknown target'}`,
		evidence: {
			url: record.url ?? null,
			class: record.class,
			status: record.status ?? null,
			resourceType: record.resourceType ?? null,
			correlatedWith: correlatedWith ?? null,
		},
	};
}

/**
 * Classifies slow responses (threshold check).
 */
export function classifySlowResponses(responses, thresholds = {}) {
	const effective = { ...DEFAULT_THRESHOLDS, ...thresholds };
	const slow = [];
	let previousTs = null;
	for (const response of Array.isArray(responses) ? responses : []) {
		// Latency approximation: gap to the previous observed response is
		// unreliable; the true latency comes from requestStartedAt where the
		// bridge tracked it. Without it we do NOT guess — only responses the
		// caller stamped with latencyMs participate.
		if (typeof response.latencyMs === 'number' && response.latencyMs > effective.slowResponseMs) {
			slow.push({ ...response, class: RUNTIME_CLASSES.SLOW_RESPONSE, severity: 'info', informational: true });
		}
	}
	return slow;
}
