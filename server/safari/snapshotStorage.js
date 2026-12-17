/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · storage & history
 * (ticket #23807).
 *
 * Dual-store persistence exactly on the Chrome seams:
 *   - local mode: runStore.commit(session, 'dom-snapshot' / 'dom-snapshot-diff')
 *   - postgres mode: repository.persistDomSnapshot / persistDomDiff
 * Safari identity rides the payload (browser: 'Safari').
 *
 * Integrity invariants:
 *   - content-hash duplicate prevention (repeated identical captures store
 *     once — idempotent saves, honest duplicate reporting)
 *   - FIFO retention with dependent-diff cleanup: evicting a snapshot also
 *     evicts the diffs that reference it → NO ORPHANED DIFFS
 *   - retrieval by executionId; historical comparison of any two stored
 *     snapshots of the SAME document identity (cross-document guard
 *     respected — 409-shaped refusal, not a bogus diff)
 */
import { createSafariLogger } from './logging.js';
import { createHash } from 'node:crypto';

const DEFAULT_CONFIG = Object.freeze({ retentionPerRun: 50 });

export function createSafariSnapshotStorage(options = {}) {
	const runStore = options.runStore ?? null;
	const repository = options.repository ?? null;
	const config = { ...DEFAULT_CONFIG, ...(options.config ?? {}) };
	const logger = options.logger ?? createSafariLogger();
	const state = {
		// runId → [{snapshotId, contentHash, sequenceNumber, storedAt, approxBytes, executionId, pageUrl}]
		byRun: new Map(),
		// snapshotId → snapshot record
		snapshots: new Map(),
		// diffId → { diffId, snapshotId, previousSnapshotId, report, storedAt, executionId }
		diffs: new Map(),
		persistFailures: [],
		duplicateSaves: 0,
		evicted: 0,
	};

	if (!runStore && !repository) {
		throw Object.assign(new Error('createSafariSnapshotStorage needs a runStore (local) or a repository (postgres).'), { code: 'SAFARI_SNAPSHOT_STORAGE_NO_BACKEND' });
	}

	function backend() {
		return repository ? 'postgres' : 'local';
	}

	function contentHashOf(snapshot) {
		const parts = (snapshot.documents ?? []).map(document =>
			[document.frameId, (document.elements ?? []).map(element => element.fingerprint?.hash ?? `${element.nodeName}:${element.nodeIndex}`).join(',')]
		);
		return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
	}

	/**
	 * Saves a snapshot. Idempotent by content hash: an identical capture
	 * within the same run reports the existing record (counted, never
	 * duplicated). Storage failures are surfaced on the result and recorded —
	 * the in-memory copy survives for the session summary.
	 */
	async function save({ session, snapshot }) {
		const contentHash = contentHashOf(snapshot);
		const runId = snapshot.runId;
		const runEntries = state.byRun.get(runId) ?? [];
		const duplicate = runEntries.find(entry => entry.contentHash === contentHash);
		if (duplicate) {
			state.duplicateSaves++;
			return { status: 'duplicate', snapshotId: duplicate.snapshotId, reason: 'content hash identical to a stored snapshot of this run — not stored twice', contentHash };
		}
		const entry = {
			snapshotId: snapshot.snapshotId,
			contentHash,
			sequenceNumber: snapshot.sequenceNumber,
			storedAt: new Date().toISOString(),
			approxBytes: snapshot.approxBytes ?? 0,
			executionId: snapshot.executionId ?? null,
			runId,
			pageUrl: snapshot.pageUrl,
			documentIdentity: (snapshot.documents ?? []).map(d => d.frameId).sort().join('|'),
		};
		try {
			if (backend() === 'postgres') {
				// Real runRepository signature: single { runId, payload } object.
				await repository.persistDomSnapshot({ runId: session.runId ?? session.id, payload: { ...snapshot, browser: 'Safari', contentHash } });
			} else {
				await runStore.commit(session, 'dom-snapshot', { checkpoint: true, snapshot: { ...snapshot, browser: 'Safari', contentHash } });
			}
		} catch (error) {
			state.persistFailures.push({ snapshotId: snapshot.snapshotId, at: new Date().toISOString(), reason: String(error?.message ?? 'persist threw') });
			logger.event('snapshot-storage.save-failed', 'failed', { snapshotId: snapshot.snapshotId, error: String(error?.message).slice(0, 200) });
			// The in-memory copy survives; the failure is on the record.
			state.byRun.set(runId, [...runEntries, entry]);
			state.snapshots.set(snapshot.snapshotId, snapshot);
			return { status: 'stored-with-failure', snapshotId: snapshot.snapshotId, persistFailed: true, persistFailureReason: String(error?.message ?? 'persist threw'), contentHash };
		}
		state.byRun.set(runId, [...runEntries, entry]);
		state.snapshots.set(snapshot.snapshotId, snapshot);
		return { status: 'stored', snapshotId: snapshot.snapshotId, contentHash };
	}

	/** Saves a diff/report tied to its snapshot pair. */
	async function saveDiff({ session, snapshotId, previousSnapshotId, report }) {
		// Unique per (snapshotId, previousSnapshotId) pair — saving a second
		// diff for the same snapshot with a different baseline must never
		// overwrite the first: history integrity beats map convenience.
		const diffId = `diff-${snapshotId}<-${previousSnapshotId ?? 'initial'}`;
		let persistFailed = false;
		let persistFailureReason = null;
		try {
			if (backend() === 'postgres') {
				// Real runRepository signature: single { runId, payload } object,
				// payload carrying the snapshot pair the DB constraint needs.
				await repository.persistDomDiff({ runId: session.runId ?? session.id, payload: { ...report, browser: 'Safari', diffId, snapshotId, previousSnapshotId } });
			} else {
				await runStore.commit(session, 'dom-snapshot-diff', { report: { ...report, browser: 'Safari', diffId, snapshotId, previousSnapshotId } });
			}
		} catch (error) {
			persistFailed = true;
			persistFailureReason = String(error?.message ?? 'persist threw');
			state.persistFailures.push({ diffId, at: new Date().toISOString(), reason: persistFailureReason });
			logger.event('snapshot-storage.save-diff-failed', 'failed', { diffId, error: persistFailureReason.slice(0, 200) });
		}
		const record = { diffId, snapshotId, previousSnapshotId, report, storedAt: new Date().toISOString(), executionId: report.executionId ?? null };
		state.diffs.set(diffId, record);
		if (persistFailed) {
			// Failure is on the record, never silent: same honesty contract as save().
			return { status: 'stored-with-failure', diffId, persistFailed: true, persistFailureReason };
		}
		return { status: 'stored', diffId };
	}

	function list({ runId, executionId } = {}) {
		let entries = [];
		if (runId) {
			entries = state.byRun.get(runId) ?? [];
		} else {
			for (const run of state.byRun.values()) entries = [...entries, ...run];
		}
		if (executionId) entries = entries.filter(entry => entry.executionId === executionId);
		return entries.sort((a, b) => a.sequenceNumber - b.sequenceNumber).map(entry => ({ ...entry, snapshot: state.snapshots.get(entry.snapshotId) ?? null }));
	}

	function get(snapshotId) {
		const entry = [...state.byRun.values()].flat().find(candidate => candidate.snapshotId === snapshotId);
		if (!entry) return null;
		return { ...entry, snapshot: state.snapshots.get(snapshotId) ?? null };
	}

	function listDiffs({ executionId } = {}) {
		let records = [...state.diffs.values()];
		if (executionId) records = records.filter(record => record.executionId === executionId);
		return records.sort((a, b) => String(a.storedAt).localeCompare(String(b.storedAt)));
	}

	function getDiff(diffId) {
		return state.diffs.get(diffId) ?? null;
	}

	/**
	 * FIFO retention: evicts the OLDEST snapshots of a run beyond
	 * retentionPerRun AND every diff that references an evicted snapshot —
	 * snapshot/diff referential integrity is preserved by construction.
	 */
	function applyRetention(runId) {
		const limit = Math.max(1, Number(config.retentionPerRun) || 1);
		const entries = (state.byRun.get(runId) ?? []).slice();
		if (entries.length <= limit) return { evicted: 0, evictedSnapshots: [], evictedDiffs: [] };
		const excess = entries.length - limit;
		const evictedSnapshots = entries.slice(0, excess).map(entry => entry.snapshotId);
		const evictedDiffs = [];
		for (const [diffId, record] of state.diffs) {
			if (evictedSnapshots.includes(record.snapshotId) || evictedSnapshots.includes(record.previousSnapshotId)) {
				evictedDiffs.push(diffId);
				state.diffs.delete(diffId);
			}
		}
		for (const snapshotId of evictedSnapshots) state.snapshots.delete(snapshotId);
		state.byRun.set(runId, entries.slice(excess));
		state.evicted += evictedSnapshots.length;
		return { evicted: evictedSnapshots.length, evictedSnapshots, evictedDiffs };
	}

	/**
	 * Historical comparison inputs: two stored snapshots must share the same
	 * document identity (frameId set) — the cross-document guard.
	 */
	function comparisonPair(firstSnapshotId, secondSnapshotId) {
		const first = get(firstSnapshotId);
		const second = get(secondSnapshotId);
		if (!first || !second) {
			const missing = [firstSnapshotId, secondSnapshotId].filter(id => !get(id));
			return { ok: false, code: 'SNAPSHOT_NOT_FOUND', reason: `snapshot(s) not found: ${missing.join(', ')}${missing.length ? ' (possibly evicted by retention — the diff that referenced it was removed with it)' : ''}` };
		}
		// Cross-document guard: the two snapshots must cover the SAME frame
		// document set (identity of "the document" being compared).
		const firstFrames = new Set((first.snapshot?.documents ?? []).map(d => d.frameId));
		const secondFrames = new Set((second.snapshot?.documents ?? []).map(d => d.frameId));
		const framesDiffer = firstFrames.size !== secondFrames.size || [...firstFrames].some(frameId => !secondFrames.has(frameId));
		if (framesDiffer) {
			return { ok: false, code: 'DOCUMENT_IDENTITY_MISMATCH', reason: 'the two snapshots cover different document identities (frame sets differ) — refusing to compare unrelated documents' };
		}
		return { ok: true, previous: first.snapshot, current: second.snapshot };
	}

	function stats() {
		return {
			backend: backend(),
			snapshots: state.snapshots.size,
			diffs: state.diffs.size,
			duplicateSaves: state.duplicateSaves,
			evicted: state.evicted,
			persistFailures: state.persistFailures.length,
			retentionPerRun: config.retentionPerRun,
		};
	}

	return { save, saveDiff, list, get, listDiffs, getDiff, applyRetention, comparisonPair, stats, contentHashOf };
}

export { DEFAULT_CONFIG as DEFAULT_STORAGE_CONFIG };
