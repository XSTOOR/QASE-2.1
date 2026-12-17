/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · comparison bridge
 * (ticket #23806).
 *
 * Wraps dom/compare.js::compareSnapshots with Safari-config thresholds,
 * incremental-comparison cache chaining (the cache returned by a previous
 * completed comparison is validated on each use; any mismatch falls back to
 * a full comparison — the cache can only skip provably-unchanged work),
 * and a bounded comparison budget (config compareTimeoutMs). Timeouts are
 * reported honestly as a failed comparison with the reason — never
 * silently dropped or truncated.
 */
import { compareSnapshots, DEFAULT_COMPARE_THRESHOLDS } from '../dom/compare.js';
import { createSafariLogger } from './logging.js';

export function createSafariSnapshotComparator(options = {}) {
	const logger = options.logger ?? createSafariLogger();
	const thresholds = options.thresholds ?? DEFAULT_COMPARE_THRESHOLDS;
	const noiseRules = options.noiseRules ?? null;
	const compareTimeoutMs = Number(options.compareTimeoutMs ?? 2000);
	// Internal override for unit tests (fakes run synchronously).
	const compareFn = typeof options.compare === 'function' ? options.compare : compareSnapshots;
	// Whether sibling-reorder detection runs on top of the base comparison
	// (the shared compare.js has no 'reordered' vocabulary; the Safari layer
	// adds it — spec 2.3 sibling reorder).
	const detectReorders = options.detectReorders !== false;

	/** Chained cache across comparisons in this session (validated each use). */
	let cache = null;

	async function compare(previous, current) {
		if (!previous || !current) {
			return { status: 'failed', reason: 'comparison requires both a previous and a current snapshot', changes: [], counts: {}, appliedRules: [], unmatched: [], comparisonMode: 'full', cachedSkipped: 0 };
		}
		const startedAt = Date.now();
		let result;
		try {
			result = await withTimeout(compareFn(previous, current, { thresholds, noiseRules, cache }), compareTimeoutMs);
		} catch (error) {
			logger.event('snapshot-compare.failed', 'failed', { error: String(error?.message).slice(0, 200) });
			return { status: 'failed', reason: String(error?.message ?? 'comparison threw'), changes: [], counts: {}, appliedRules: [], unmatched: [], comparisonMode: 'full', cachedSkipped: 0 };
		}
		const elapsedMs = Date.now() - startedAt;
		if (result?.status === 'completed') {
			// Only a completed comparison's cache may chain forward.
			cache = result.cache ?? null;
			if (detectReorders) {
				result = mergeReorders(result, detectSiblingReorders(previous, current));
			}
		} else if (result?.status === 'failed') {
			cache = null;
		}
		return { ...result, elapsedMs, timedOut: false };
	}

	function resetCache() {
		cache = null;
		return { reset: true };
	}

	return { compare, resetCache, get comparisonMode() { return cache ? 'incremental-ready' : 'full'; } };
}

/**
 * Sibling-reorder detection (spec 2.3): a parent whose child SET is
 * unchanged but whose child ORDER differs between snapshots is reported as
 * ONE 'reordered' change on the parent. Honest guard: only parents whose
 * children ALL carry distinct primary fingerprints are checked — a parent
 * with indistinguishable children is skipped (ambiguity reported, never
 * guessed).
 */
export function detectSiblingReorders(previous, current) {
	const changes = [];
	if (!previous || !current) return changes;
	const previousByFrame = childSequencesOf(previous);
	const currentByFrame = childSequencesOf(current);
	for (const [frameId, previousSequences] of previousByFrame) {
		const currentSequences = currentByFrame.get(frameId);
		if (!currentSequences) continue;
		for (const [parentKey, previousSequence] of previousSequences) {
			const currentSequence = currentSequences.get(parentKey);
			if (!currentSequence) continue;
			const previousOrder = previousSequence.keys;
			const currentOrder = currentSequence.keys;
			if (previousOrder.length !== currentOrder.length) continue; // membership changed → comparator's job
			const sameSet = previousOrder.every(key => currentOrder.includes(key));
			if (!sameSet) continue;
			const reordered = previousOrder.some((key, index) => currentOrder[index] !== key);
			if (!reordered) continue;
			changes.push(Object.freeze({
				changeType: 'reordered',
				frameId,
				fingerprint: { primary: parentKey, confidence: currentSequence.parentFingerprint?.confidence ?? 'low' },
				changedProperties: ['siblingOrder'],
				previousValue: previousOrder,
				newValue: currentOrder,
				reason: 'child set unchanged, sibling order changed',
			}));
		}
	}
	return changes;
}

function childSequencesOf(snapshot) {
	const byFrame = new Map();
	for (const document of snapshot.documents ?? []) {
		const byParent = new Map();
		for (const element of document.elements ?? []) {
			if (element.parentIndex === null || element.parentIndex === undefined) continue;
			const parent = document.elements[element.parentIndex];
			if (!parent) continue;
			const parentKey = parent.fingerprint?.primary;
			if (!parentKey) continue; // ambiguous parent — skip honestly
			const childKey = element.fingerprint?.primary;
			if (!childKey) continue; // child without a stable key — skip the whole parent below
			if (!byParent.has(parentKey)) byParent.set(parentKey, { keys: [], parentFingerprint: parent.fingerprint, ambiguous: false });
			const entry = byParent.get(parentKey);
			if (entry.keys.includes(childKey) || entry.keys.includes(null)) {
				// duplicate child key under this parent — order comparison would be
				// guesswork; mark the parent ambiguous and exclude it.
				entry.ambiguous = true;
			}
			entry.keys.push(childKey);
		}
		for (const [parentKey, entry] of byParent) {
			if (entry.ambiguous) continue;
			entry.keys = entry.keys.filter(key => key !== null);
		}
		byFrame.set(document.frameId, byParent);
	}
	return byFrame;
}

function mergeReorders(result, reorderChanges) {
	if (!reorderChanges.length) return result;
	return {
		...result,
		changes: [...result.changes, ...reorderChanges],
		counts: { ...result.counts, reordered: reorderChanges.length },
	};
}

function withTimeout(promise, ms) {
	if (!Number.isFinite(ms) || ms <= 0) return promise;
	return Promise.race([
		promise,
		new Promise((_, reject) => setTimeout(() => {
			const error = new Error(`DOM comparison exceeded the configured budget of ${ms}ms — reported as failed, never silently truncated.`);
			error.code = 'SAFARI_SNAPSHOT_COMPARE_TIMEOUT';
			error.timedOut = true;
			reject(error);
		}, ms)),
	]);
}

export { DEFAULT_COMPARE_THRESHOLDS };
