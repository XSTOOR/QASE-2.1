/**
 * Safari DOM Intelligence Engine — Phase 08 · before/after DOM
 * comparison (ticket #24034; Prompt 08 §6 rule 6 / §5 DOM comparison).
 *
 * Wraps the Phase 05 snapshot + compare stack — NO new comparison logic:
 *   before = snapshotService.captureSnapshot(context)
 *   after  = snapshotService.captureSnapshot(context)
 *   diff   = snapshotCompare.compare(before, after)
 *
 * The step record receives diffId + change counts; when the snapshot
 * service is unavailable the record degrades honestly
 * (snapshotUnavailable reason) — the validation layer still runs on
 * direct state reads and the step is never skipped for a missing diff.
 */
import { createSafariSnapshotComparator } from './snapshotCompare.js';

let diffCounter = 0;

/**
 * Create the interaction DOM diff service.
 *
 * @param {object} options
 *   snapshotService — Phase 05 createSafariSnapshotService instance (optional;
 *                     absent ⇒ honest snapshotUnavailable records)
 *   comparator      — Phase 05 createSafariSnapshotComparator instance
 *                     (optional; a fresh one is created per service)
 *   logger          — structured logger (optional)
 */
export function createSafariInteractionDiffService({ snapshotService, comparator, logger } = {}) {
	const log = logger ?? { event: () => {}, warn: () => {} };
	const compareFn = comparator ?? createSafariSnapshotComparator({ compareTimeoutMs: 2000 });

	function snapshotUnavailable(reason) {
		return { ok: false, status: 'snapshot-unavailable', diffId: null, reason, counts: null };
	}

	async function capture(context, role) {
		if (!snapshotService || typeof snapshotService.captureSnapshot !== 'function') {
			return snapshotUnavailable('No Phase 05 snapshot service is wired to the interaction diff layer — DOM before/after evidence is not captured for this step; state reads still validate the outcome.');
		}
		try {
			const result = await snapshotService.captureSnapshot({ ...context, checkpoint: `interaction-${role}` });
			// Snapshot records carry snapshotStatus (dom/snapshotModel vocabulary).
			const status = result?.snapshotStatus ?? result?.status;
			if (result && (status === 'completed' || status === 'partially completed')) {
				return { ok: true, status, snapshot: result };
			}
			return snapshotUnavailable(`Snapshot capture ${status ?? 'failed'}: ${result?.reason ?? 'unknown capture failure'}`);
		} catch (error) {
			return snapshotUnavailable(`Snapshot capture threw: ${String(error?.message ?? error)}`);
		}
	}

	/**
	 * Capture before/after snapshots around an action and diff them.
	 * `action` is an async fn executed between the two captures.
	 * Returns { ok, diffId, before, after, diff: { changes, counts } | null,
	 *   counts | null, reason? }.
	 */
	async function aroundAction(action, context = {}) {
		const before = await capture(context, 'before');
		if (!before.ok) {
			// Degrade honestly: run the action anyway; the step validates via
			// state reads, and the record notes the missing diff evidence.
			const actionResult = await runAction(action);
			return { ok: false, status: 'snapshot-unavailable', diffId: null, before, after: null, diff: null, counts: null, actionResult, reason: before.reason };
		}
		const actionResult = await runAction(action);
		const after = await capture(context, 'after');
		if (!after.ok) {
			return { ok: false, diffId: null, before, after, diff: null, counts: null, actionResult, reason: after.reason };
		}
		const diff = await compareFn.compare(before.snapshot, after.snapshot);
		diffCounter += 1;
		const diffId = `interaction-diff-${diffCounter}`;
		if (diff?.status !== 'completed' && diff?.status !== 'partially completed') {
			return { ok: false, diffId, before, after, diff: null, counts: null, actionResult, reason: `Comparison failed: ${diff?.reason ?? 'unknown comparison failure'}` };
		}
		const counts = summarizeCounts(diff);
		log.event('interaction-diff.completed', 'initialized', { diffId, counts });
		return { ok: true, diffId, before, after, diff, counts, actionResult };
	}

	async function runAction(action) {
		if (typeof action !== 'function') return null;
		try { return await action(); } catch (error) { return { ok: false, status: 'action-threw', reason: String(error?.message ?? error) }; }
	}

	return { aroundAction, comparator: compareFn };
}

/** Change counts off a compareSnapshots result (categories → aggregate).
 * Aggregate buckets (added/removed/modified/moved) are kept separate from
 * the raw per-type counts by prefixing per-type entries with `type:` —
 * canonical names like 'added' are BOTH a type and an aggregate, and
 * sharing the key would double-count. */
export function summarizeCounts(diff) {
	if (!diff) return null;
	const changes = Array.isArray(diff.changes) ? diff.changes : [];
	const counts = { total: changes.length };
	for (const change of changes) {
		const type = String(change?.type ?? change?.changeType ?? 'unknown');
		counts[`type:${type}`] = (counts[`type:${type}`] ?? 0) + 1;
		if (type === 'added' || type === 'inserted') counts.added = (counts.added ?? 0) + 1;
		if (type === 'removed') counts.removed = (counts.removed ?? 0) + 1;
		if (type === 'modified' || type === 'attribute-modified' || type === 'text-modified') counts.modified = (counts.modified ?? 0) + 1;
		if (type === 'moved' || type === 'reordered') counts.moved = (counts.moved ?? 0) + 1;
	}
	return counts;
}
