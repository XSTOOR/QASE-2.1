/**
 * Runtime error correlation (DOM Intelligence Engine Phase 9, #22033).
 *
 * Associates console errors and runtime exceptions with the network request
 * that preceded them (same window conventions as dynamic/network.js), and
 * detects missing DOM updates after responses to interactive actions —
 * reusing plausibleRenderFor's windowing semantics rather than duplicating
 * them.
 */
import { RUNTIME_CLASSES } from './status.js';

const DEFAULT_CORRELATION_WINDOW_MS = 5000;

/**
 * Finds the latest response that completed shortly BEFORE an error record.
 * Mirrors the delivery-lag conventions of dynamic/network.js: an error at
 * time T matches a response in [T - window, T + tolerance].
 */
export function findPrecedingRequest(errorRecord, responses, { windowMs = DEFAULT_CORRELATION_WINDOW_MS, lagToleranceMs = 50 } = {}) {
	if (!errorRecord?.ts || !Array.isArray(responses) || responses.length === 0) return null;
	let best = null;
	let bestRank = -Infinity;
	for (const response of responses) {
		if (response.ts == null) continue;
		const delta = errorRecord.ts - response.ts;
		if (delta >= -lagToleranceMs && delta <= windowMs) {
			// Rank by user-impact plausibility, not just recency: a failing
			// request beats a healthy one; a 5xx beats a 4xx; an app-surface
			// resource (xhr/fetch/document) beats a sub-resource 404.
			const rank = responseImpactRank(response);
			if (rank > bestRank || (rank === bestRank && response.ts > best?.ts)) {
				best = response;
				bestRank = rank;
			}
		}
	}
	return best;
}

/** Higher = more plausibly the request whose failure explains the error. */
function responseImpactRank(response) {
	let rank = 0;
	const status = response.status ?? 0;
	if (status >= 500) rank += 4;
	else if (status >= 400) rank += 2;
	if (response.class === RUNTIME_CLASSES.RESOURCE_LOAD_FAILED) rank += 2;
	if (typeof response.resourceType === 'string' && /^(xhr|fetch|document)$/.test(response.resourceType)) rank += 2;
	return rank;
}

/**
 * Correlates error records with responses and with mutation groups (UI
 * updates). Produces correlations:
 *  - console/runtime error + preceding failed/slow response → correlated pair
 *  - successful response to an interactive action + NO subsequent UI update
 *    group → no-dom-update-after-response (honest: only when interaction
 *    evidence exists, matching dynamic/network.js conventions)
 */
export function correlateRuntime({ errorRecords, responses, mutationGroups, interactions = [], windowMs = DEFAULT_CORRELATION_WINDOW_MS } = {}) {
	const correlations = [];
	const responsesList = Array.isArray(responses) ? responses : [];
	const groups = Array.isArray(mutationGroups) ? mutationGroups : [];

	// 1. Error → request correlation.
	for (const error of Array.isArray(errorRecords) ? errorRecords : []) {
		const request = findPrecedingRequest(error, responsesList, { windowMs });
		if (request) {
			const failed = (request.status ?? 0) >= 400 || request.class === RUNTIME_CLASSES.RESOURCE_LOAD_FAILED;
			correlations.push({
				kind: 'error-request',
				error: error.kind,
				errorText: error.text?.slice(0, 200) ?? null,
				ts: error.ts,
				url: request.url,
				status: request.status ?? null,
				failed,
				informational: !failed,
			});
		}
	}

	// 2. Missing DOM update after an interactive response: an interaction
	// completed (record exists) whose triggering response succeeded but no
	// UI-update group followed within the window.
	for (const interaction of Array.isArray(interactions) ? interactions : []) {
		const response = findInteractionResponse(interaction, responsesList);
		if (!response || (response.status ?? 0) >= 400) continue;
		const updated = groups.some(group => group?.startedAt != null && response.ts != null
			&& group.startedAt > response.ts - 50 && group.startedAt < response.ts + windowMs);
		if (!updated) {
			correlations.push({
				kind: 'no-dom-update-after-response',
				ts: response.ts,
				url: response.url,
				status: response.status,
				// #24924: the interaction's evidence id rides the correlation so
				// issue records can carry relatedInteractionId.
				interactionId: interaction.id ?? null,
				selector: interaction.selector ?? null,
				action: interaction.action ?? null,
				informational: false,
				severity: 'medium',
			});
		}
	}

	return correlations;
}

/** Finds the response most plausibly triggered by a recorded interaction. */
function findInteractionResponse(interaction, responses) {
	if (!interaction?.ts) return null;
	let best = null;
	for (const response of responses) {
		if (response.ts == null) continue;
		const delta = response.ts - interaction.ts;
		// Response arrives 0..window after the action.
		if (delta >= -50 && delta <= 5000) {
			if (!best || response.ts < best.ts) best = response;
		}
	}
	return best;
}
