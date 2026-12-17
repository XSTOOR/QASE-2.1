/**
 * DOM Intelligence Phase 10 A — repeated failed / slow request analysis (§5, §8).
 *
 * Groups collected records by (method, url) and flags repetition:
 *  - REPEAT_FAILURE_THRESHOLD identical failures → repeat finding flag
 *  - repeated slow responses (≥ REPEAT_SLOW_THRESHOLD over threshold)
 *
 * Repeats are candidates for VERIFICATION only — a repeat is never
 * auto-classified as a defect (spec §12: environment/connectivity issues
 * can cause repeats).
 */
export const REPEAT_FAILURE_THRESHOLD = 3;
export const REPEAT_SLOW_THRESHOLD = 2;

function fingerprint(url = '') {
	const text = String(url);
	// Normalize query strings away for grouping: same endpoint, different
	// query values still counts as the same request target.
	const base = text.split('?')[0];
	// Strip run-local HMAC-fingerprint path segments (policy-masked URLs
	// like /path-<fingerprint> collapse to one target anyway).
	return base.toLowerCase();
}

function isFailure(record) {
	if (record.kind === 'request-failed' || record.kind === 'aborted-request') return true;
	if (record.kind === 'response-failure' && record.informational === false) return true;
	if (Number.isInteger(record.status) && record.status >= 400 && record.informational === false) return true;
	return false;
}

function isSlow(record) {
	return record.kind === 'slow-response' || (record.latencyMs != null && record.slow === true);
}

/**
 * @param {Array} records Collected runtime records.
 * @param {object} [options] {failureThreshold, slowThreshold, slowResponseMs}
 * @returns {object} { repeats: [{method, url, fingerprint, count, kind, firstTs, lastTs, slowCount?, avgLatencyMs?, samples}], summary: {failedRepeats, slowRepeats} }
 */
export function analyzeRepeats(records = [], options = {}) {
	const failureThreshold = options.failureThreshold ?? REPEAT_FAILURE_THRESHOLD;
	const slowThreshold = options.slowThreshold ?? REPEAT_SLOW_THRESHOLD;
	const slowResponseMs = options.slowResponseMs ?? 1500;

	const groups = new Map();
	for (const record of records ?? []) {
		if (!record || typeof record !== 'object') continue;
		const target = record.url;
		if (target == null) continue;
		const key = `${String(record.method ?? 'GET')} ${fingerprint(target)}`;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(record);
	}

	const repeats = [];
	for (const [key, group] of groups) {
		const failures = group.filter(isFailure);
		const slows = group.filter(r => isSlow(r)
			|| (Number.isFinite(r.latencyMs) && r.latencyMs > slowResponseMs));
		const slowCount = slows.length;

		if (failures.length >= failureThreshold) {
			repeats.push({
				kind: 'repeated-failure',
				method: group[0].method ?? 'GET',
				url: group[0].url,
				fingerprint: key,
				count: failures.length,
				firstTs: failures[0].ts ?? null,
				lastTs: failures[failures.length - 1].ts ?? null,
				verificationOnly: true,
			});
			continue;
		}
		if (slowCount >= slowThreshold) {
			const latencies = slows.map(r => r.latencyMs).filter(Number.isFinite);
			repeats.push({
				kind: 'repeated-slow',
				method: group[0].method ?? 'GET',
				url: group[0].url,
				fingerprint: key,
				count: slowCount,
				slowCount,
				avgLatencyMs: latencies.length
					? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
					: null,
				thresholdMs: slowResponseMs,
				firstTs: slows[0].ts ?? null,
				lastTs: slows[slows.length - 1].ts ?? null,
				verificationOnly: true,
			});
		}
	}

	return {
		repeats,
		summary: {
			failedRepeats: repeats.filter(r => r.kind === 'repeated-failure').length,
			slowRepeats: repeats.filter(r => r.kind === 'repeated-slow').length,
		},
	};
}
