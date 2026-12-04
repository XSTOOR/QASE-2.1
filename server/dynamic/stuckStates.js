/**
 * Stuck-state validation (Phase 8.5).
 *
 * Monitors scoped elements for stuck-loading, remains-hidden-after-success,
 * remains-disabled-after-response, detached-while-observed and incomplete
 * animation state. Legitimate waits (aria-busy WITH an in-flight request)
 * are distinguished from genuinely stuck ones via network correlation —
 * never by guessing.
 */

import { evaluateLoadingHealth } from './network.js';

export const STUCK_STATES = Object.freeze([
	'stuck-loading',
	'remains-hidden-after-successful-response',
	'remains-disabled-after-response',
	'detached-while-observed',
	'incomplete-animation-state',
]);

export const DEFAULT_STUCK_LIMITS = Object.freeze({
	/** How long a busy state may persist without an in-flight request. */
	stuckLoadingMs: 8000,
	/** Grace after a successful response before "still hidden/disabled" flags. */
	settleAfterResponseMs: 800,
});

/**
 * Loading-indicator stuck check. Reuses the network correlation
 * (evaluateLoadingHealth) — honest classifications only:
 * stuck-no-request / stuck-after-failure / legitimate-wait / waiting.
 */
export function checkStuckLoading({ observation, inflight, failedResponses = [], now = Date.now(), limits = {} } = {}) {
	const record = evaluateLoadingHealth({ loadingObservation: observation, inflight, failedResponses, now, thresholds: limits });
	if (!record) return null;
	if (record.classification === 'legitimate-wait' || record.classification === 'waiting') return null;
	return {
		type: 'stuck-loading',
		selector: observation.selector,
		elementFingerprint: observation.elementFingerprint,
		classification: record.classification,
		presentMs: record.presentMs,
		classes: record.classes,
		busyAria: record.busyAria,
		inflightCount: record.inflightCount,
		reason: record.reason,
	};
}

/**
 * Remains-hidden-after-success: an element (e.g. a results container, an
 * expandable panel) that is still hidden after a successful response that
 * should have revealed it, beyond the settle grace.
 * `observation`: { hiddenSince, selector, classes } — hidden at last read.
 */
export function checkRemainsHidden({ observation, responses = [], now = Date.now(), limits = {} } = {}) {
	const effective = { ...DEFAULT_STUCK_LIMITS, ...limits };
	if (!observation || observation.visible === true) return null;
	const hiddenSince = observation.hiddenSince ?? null;
	if (hiddenSince === null) return null;
	const relevant = (Array.isArray(responses) ? responses : []).filter(r =>
		typeof r?.ts === 'number' && r.status >= 200 && r.status < 400
		&& r.ts >= hiddenSince - 200);
	if (!relevant.length) return null;
	const latest = relevant.reduce((a, b) => (a.ts > b.ts ? a : b));
	if (now - latest.ts < effective.settleAfterResponseMs) return null;
	return {
		type: 'remains-hidden-after-successful-response',
		hiddenForMs: now - hiddenSince,
		lastSuccessfulResponse: { url: String(latest.url ?? '').slice(0, 300), status: latest.status, ts: latest.ts },
		reason: `Element still hidden ${now - latest.ts}ms after a successful response (${latest.status}) that should have revealed it.`,
	};
}

/**
 * Remains-disabled-after-response: a control still disabled after the
 * request that gates it completed successfully, beyond the grace window.
 * `observation`: { disabledSince, selector }.
 */
export function checkRemainsDisabled({ observation, responses = [], now = Date.now(), limits = {} } = {}) {
	const effective = { ...DEFAULT_STUCK_LIMITS, ...limits };
	if (!observation || observation.enabled !== false) return null;
	const disabledSince = observation.disabledSince ?? null;
	if (disabledSince === null) return null;
	const relevant = (Array.isArray(responses) ? responses : []).filter(r =>
		typeof r?.ts === 'number' && r.status >= 200 && r.status < 400 && r.ts >= disabledSince - 200);
	if (!relevant.length) return null;
	const latest = relevant.reduce((a, b) => (a.ts > b.ts ? a : b));
	if (now - latest.ts < effective.settleAfterResponseMs) return null;
	return {
		type: 'remains-disabled-after-response',
		disabledForMs: now - disabledSince,
		lastSuccessfulResponse: { url: String(latest.url ?? '').slice(0, 300), status: latest.status, ts: latest.ts },
		reason: `Control still disabled ${now - latest.ts}ms after a successful response (${latest.status}).`,
	};
}

/**
 * Detached-while-observed: from Phase 8.2 lifecycle records — an element the
 * observation had referenced was removed from the DOM during the window.
 */
export function checkDetachedWhileObserved({ lifecycleRecords = [], observedFingerprints = [] } = {}) {
	const observed = new Set(Array.isArray(observedFingerprints) ? observedFingerprints.filter(Boolean) : []);
	const out = [];
	for (const record of Array.isArray(lifecycleRecords) ? lifecycleRecords : []) {
		const fp = record?.elementFingerprint;
		if (!fp || !observed.has(fp)) continue;
		const removed = (record.events ?? []).some(e => e?.type === 'removed');
		const detached = (record.events ?? []).some(e => e?.type === 'detached-during-test');
		if (removed || detached) {
			out.push({
				type: 'detached-while-observed',
				elementFingerprint: fp,
				lifecycleEventTypes: (record.events ?? []).map(e => e.type),
				timestamp: record.timestamp ?? null,
				reason: 'Element referenced by an active observation was removed from the DOM during the window.',
			});
		}
	}
	return out;
}

/**
 * Incomplete animation state: from Phase 8.4 records — an animation on an
 * observed element that finished without reaching its declared end state,
 * or a declared animation that never started (past the timeout).
 */
export function checkIncompleteAnimation({ animationRecords = [], neverStarted = [], observedFingerprints = [], endStateChecks = [] } = {}) {
	const observed = new Set(Array.isArray(observedFingerprints) ? observedFingerprints.filter(Boolean) : []);
	const out = [];
	for (const record of Array.isArray(animationRecords) ? animationRecords : []) {
		const fp = record?.targetFingerprint;
		if (!fp || observed.size > 0 && !observed.has(fp)) continue;
		if (record.animationState === 'never-started') {
			out.push({
				type: 'incomplete-animation-state',
				animationId: record.animationId,
				animationState: record.animationState,
				elementFingerprint: fp,
				reason: record.reason ?? `Animation ${record.animationId} declared but never observed running.`,
			});
		}
	}
	for (const never of Array.isArray(neverStarted) ? neverStarted : []) {
		const fp = never?.targetFingerprint;
		if (!fp || observed.size > 0 && !observed.has(fp)) continue;
		out.push({
			type: 'incomplete-animation-state',
			animationId: never.animationId,
			animationState: 'never-started',
			elementFingerprint: fp,
			reason: never.reason ?? `Animation ${never.animationId} never started.`,
		});
	}
	for (const check of Array.isArray(endStateChecks) ? endStateChecks : []) {
		if (!check || check.reached !== false) continue;
		out.push({
			type: 'incomplete-animation-state',
			animationId: check.animationId ?? null,
			animationState: 'end-state-not-reached',
			elementFingerprint: check.elementFingerprint ?? null,
			property: check.property ?? null,
			reason: check.reason ?? 'Animation finished but the property did not reach its declared end value.',
		});
	}
	return out;
}

/**
 * Full stuck-state derivation for one observation window.
 * Every input is optional; only checks with evidence produce records.
 */
export function deriveStuckStates({
	loadingObservations = [],
	inflight = null,
	failedResponses = [],
	responses = [],
	lifecycleRecords = [],
	animationRecords = [],
	neverStarted = [],
	observedFingerprints = [],
	endStateChecks = [],
	now = Date.now(),
	limits = {},
} = {}) {
	const records = [];
	for (const observation of Array.isArray(loadingObservations) ? loadingObservations : []) {
		const stuck = checkStuckLoading({ observation, inflight, failedResponses, now, limits });
		if (stuck) records.push(stuck);
	}
	const hidden = checkRemainsHidden({ observation: Array.isArray(loadingObservations) ? loadingObservations.find(o => o?.visible === false) : null, responses, now, limits });
	// remains-hidden is for hidden CONTENT containers, distinct from loading
	// indicators; callers pass `hiddenObservation` separately when scoped.
	if (hidden) records.push(hidden);
	const disabled = checkRemainsDisabled({ observation: Array.isArray(loadingObservations) ? loadingObservations.find(o => o?.enabled === false) : null, responses, now, limits });
	if (disabled) records.push(disabled);
	records.push(...checkDetachedWhileObserved({ lifecycleRecords, observedFingerprints }));
	records.push(...checkIncompleteAnimation({ animationRecords, neverStarted, observedFingerprints, endStateChecks }));
	return records;
}
