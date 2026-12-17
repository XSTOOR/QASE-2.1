/**
 * Edge Phase 05 · snapshot history, baseline & storage (ticket #24477).
 *
 * REUSE ONLY — mirrors the Safari dual-store pattern
 * (server/safari/snapshotStorage.js) on the SAME seams; no new database
 * table, no second engine:
 *   - local mode:  runStore.commit(session, 'dom-snapshot' /
 *     'dom-snapshot-diff') — identical checkpoint names as Safari so the
 *     existing run payload surface already knows how to carry them.
 *   - postgres mode: repository.persistDomSnapshot / persistDomDiff.
 *   - Edge identity rides the payload (browser: 'Microsoft Edge').
 *
 * Integrity invariants (same honesty contract as Safari):
 *   - content-hash duplicate prevention (idempotent saves, honest
 *     'duplicate' reporting — never stored twice)
 *   - FIFO retention with dependent-diff eviction → NO ORPHANED DIFFS
 *   - corrupted/incomplete snapshots are FLAGGED and excluded from
 *     comparisons, never silently dropped
 *   - baseline selection + previous/current pair retrieval with the
 *     cross-document guard
 *   - persistence failure recorded on the result (in-memory copy survives)
 *
 * The content hash reuses the capture service's hash
 * (edge/snapshotService.js contentHashOfRecord) — one hash definition per
 * track, recorded on the snapshot record itself.
 */
import { createHash } from 'node:crypto';

const DEFAULT_CONFIG = Object.freeze({ retentionPerRun: 50 });

/** Structural validation — a snapshot record must carry the honest core. */
function validateSnapshot(snapshot) {
	const errors = [];
	if (!snapshot || typeof snapshot !== 'object') return ['snapshot payload missing'];
	if (!snapshot.snapshotId) errors.push('snapshotId missing');
	if (!Array.isArray(snapshot.documents)) errors.push('documents array missing');
	else if (snapshot.documents.some(doc => !Array.isArray(doc.elements))) errors.push('a document is missing its elements array');
	if (!snapshot.timestamp) errors.push('timestamp missing');
	if (snapshot.snapshotStatus === undefined) errors.push('snapshotStatus missing');
	return errors;
}

export function createEdgeSnapshotStorage(options = {}) {
	const runStore = options.runStore ?? null;
	const repository = options.repository ?? null;
	const config = { ...DEFAULT_CONFIG, ...(options.config ?? {}) };
	const diagnostics = options.diagnostics ?? null; // edge/diagnostics.js (optional)

	const state = {
		// runId → [{snapshotId, contentHash, sequenceNumber, storedAt, approxBytes, executionId, pageUrl, corrupted}]
		byRun: new Map(),
		// snapshotId → snapshot record
		snapshots: new Map(),
		// snapshotId → flag record (corrupted / incomplete)
		flags: new Map(),
		// diffId → { diffId, snapshotId, previousSnapshotId, report, storedAt, executionId }
		diffs: new Map(),
		persistFailures: [],
		duplicateSaves: 0,
		evicted: 0,
		corruptedCount: 0,
	};

	if (!runStore && !repository) {
		throw Object.assign(new Error('createEdgeSnapshotStorage needs a runStore (local) or a repository (postgres).'), { code: 'EDGE_SNAPSHOT_STORAGE_NO_BACKEND' });
	}

	function backend() {
		return repository ? 'postgres' : 'local';
	}

	function diag(name, fields = {}) {
		diagnostics?.event?.('SESSION_CLEANUP', name, fields);
	}

	/**
	 * Content hash for duplicate prevention. Prefers the record's own hash
	 * (minted at capture time by snapshotService.contentHashOfRecord) so the
	 * stored hash and the comparison hash are the SAME definition; falls
	 * back to recomputing it here for records that arrive without one.
	 */
	function contentHashOf(snapshot) {
		if (snapshot?.contentHash && typeof snapshot.contentHash === 'string') return snapshot.contentHash;
		const parts = (snapshot?.documents ?? []).map(document =>
			[document.frameId, (document.elements ?? []).map(element => element.fingerprint?.hash ?? `${element.nodeName}:${element.nodeIndex}`).join(',')]
		);
		return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
	}

	/**
	 * Saves a snapshot. Idempotent by content hash within the same run;
	 * structural validation flags (not drops) corrupted payloads; storage
	 * failures are surfaced on the result and recorded.
	 */
	async function save({ session, snapshot }) {
		const validationErrors = validateSnapshot(snapshot);
		const corrupted = validationErrors.length > 0;
		const contentHash = corrupted ? `invalid:${createHash('sha256').update(JSON.stringify(validationErrors)).digest('hex').slice(0, 12)}` : contentHashOf(snapshot);
		const runId = snapshot?.runId ?? session?.runId ?? session?.id ?? 'edge-run';
		const runEntries = state.byRun.get(runId) ?? [];

		if (corrupted) {
			state.corruptedCount++;
			state.flags.set(snapshot?.snapshotId ?? `unknown-${Date.now()}`, {
				reason: 'structural validation failed',
				errors: validationErrors,
				at: new Date().toISOString(),
			});
			diag('edge.snapshot-storage.corrupted', { snapshotId: snapshot?.snapshotId, errors: validationErrors });
			// Stored but flagged: retrievable, excluded from comparisons — never silently dropped.
			const entry = {
				snapshotId: snapshot?.snapshotId ?? `corrupted-${state.corruptedCount}`,
				contentHash,
				sequenceNumber: snapshot?.sequenceNumber ?? runEntries.length + 1,
				storedAt: new Date().toISOString(),
				approxBytes: 0,
				executionId: snapshot?.executionId ?? null,
				runId,
				pageUrl: snapshot?.pageUrl ?? null,
				corrupted: true,
			};
			state.byRun.set(runId, [...runEntries, entry]);
			state.snapshots.set(entry.snapshotId, snapshot ?? null);
			return { status: 'stored-corrupted', snapshotId: entry.snapshotId, corrupted: true, validationErrors, contentHash };
		}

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
			pageUrl: snapshot.pageUrl ?? snapshot.url ?? null,
			documentIdentity: (snapshot.documents ?? []).map(d => d.frameId).sort().join('|'),
		};
		try {
			if (backend() === 'postgres') {
				await repository.persistDomSnapshot({ runId: session?.runId ?? session?.id ?? runId, payload: { ...snapshot, browser: 'Microsoft Edge', contentHash } });
			} else {
				await runStore.commit(session, 'dom-snapshot', { checkpoint: true, snapshot: { ...snapshot, browser: 'Microsoft Edge', contentHash } });
			}
		} catch (error) {
			const reason = String(error?.message ?? 'persist threw');
			state.persistFailures.push({ snapshotId: snapshot.snapshotId, at: new Date().toISOString(), reason });
			diag('edge.snapshot-storage.save-failed', { snapshotId: snapshot.snapshotId, reason: reason.slice(0, 200) });
			// The in-memory copy survives; the failure is on the record.
			state.byRun.set(runId, [...runEntries, entry]);
			state.snapshots.set(snapshot.snapshotId, snapshot);
			return { status: 'stored-with-failure', snapshotId: snapshot.snapshotId, persistFailed: true, persistFailureReason: reason, contentHash };
		}
		state.byRun.set(runId, [...runEntries, entry]);
		state.snapshots.set(snapshot.snapshotId, snapshot);
		return { status: 'stored', snapshotId: snapshot.snapshotId, contentHash };
	}

	/** Saves a diff/report tied to its snapshot pair (Safari pattern). */
	async function saveDiff({ session, snapshotId, previousSnapshotId, report }) {
		const diffId = `diff-${snapshotId}<-${previousSnapshotId ?? 'initial'}`;
		let persistFailed = false;
		let persistFailureReason = null;
		try {
			if (backend() === 'postgres') {
				await repository.persistDomDiff({ runId: session?.runId ?? session?.id ?? 'edge-run', payload: { ...report, browser: 'Microsoft Edge', diffId, snapshotId, previousSnapshotId } });
			} else {
				await runStore.commit(session, 'dom-snapshot-diff', { report: { ...report, browser: 'Microsoft Edge', diffId, snapshotId, previousSnapshotId } });
			}
		} catch (error) {
			persistFailed = true;
			persistFailureReason = String(error?.message ?? 'persist threw');
			state.persistFailures.push({ diffId, at: new Date().toISOString(), reason: persistFailureReason });
			diag('edge.snapshot-storage.save-diff-failed', { diffId, reason: persistFailureReason.slice(0, 200) });
		}
		const record = { diffId, snapshotId, previousSnapshotId, report, storedAt: new Date().toISOString(), executionId: report?.executionId ?? null };
		state.diffs.set(diffId, record);
		if (persistFailed) {
			return { status: 'stored-with-failure', diffId, persistFailed: true, persistFailureReason };
		}
		return { status: 'stored', diffId };
	}

	function list({ runId, executionId } = {}) {
		let entries = [];
		if (runId) entries = state.byRun.get(runId) ?? [];
		else for (const run of state.byRun.values()) entries = [...entries, ...run];
		if (executionId) entries = entries.filter(entry => entry.executionId === executionId);
		return entries
			.sort((a, b) => (a.sequenceNumber ?? 0) - (b.sequenceNumber ?? 0))
			.map(entry => ({ ...entry, snapshot: state.snapshots.get(entry.snapshotId) ?? null }));
	}

	function get(snapshotId) {
		const entry = [...state.byRun.values()].flat().find(candidate => candidate.snapshotId === snapshotId);
		if (!entry) return null;
		return { ...entry, snapshot: state.snapshots.get(snapshotId) ?? null };
	}

	/** Chronological snapshot history for a run — Edge provenance surfaces here. */
	function history({ runId, executionId, limit } = {}) {
		return list({ runId, executionId }).slice(0, Math.max(1, Number(limit) || 50));
	}

	/** Baseline: the initial snapshot (trigger 'initial'), else the oldest stored. */
	function baseline(runId) {
		const entries = list({ runId });
		if (!entries.length) return null;
		const initial = entries.find(entry => entry.snapshot?.captureTrigger === 'initial' && !entry.corrupted);
		const chosen = initial ?? entries.find(entry => !entry.corrupted) ?? null;
		return chosen ? { ...chosen, baseline: true } : null;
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
	 * referential integrity preserved by construction (Safari contract).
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
		for (const snapshotId of evictedSnapshots) {
			state.snapshots.delete(snapshotId);
			state.flags.delete(snapshotId);
		}
		state.byRun.set(runId, entries.slice(excess));
		state.evicted += evictedSnapshots.length;
		return { evicted: evictedSnapshots.length, evictedSnapshots, evictedDiffs };
	}

	/**
	 * Historical comparison inputs: two stored snapshots must (a) both exist,
	 * (b) both be uncorrupted, and (c) share the same document identity
	 * (frameId set) — the cross-document guard (Safari contract).
	 */
	function comparisonPair(firstSnapshotId, secondSnapshotId) {
		const first = get(firstSnapshotId);
		const second = get(secondSnapshotId);
		const missing = [firstSnapshotId, secondSnapshotId].filter(id => !get(id));
		if (missing.length) {
			return { ok: false, code: 'SNAPSHOT_NOT_FOUND', reason: `snapshot(s) not found: ${missing.join(', ')} (possibly evicted by retention — the diff that referenced it was removed with it)` };
		}
		const flagged = [first, second].filter(entry => entry.corrupted || state.flags.has(entry.snapshotId));
		if (flagged.length) {
			return { ok: false, code: 'SNAPSHOT_CORRUPTED', reason: `snapshot(s) flagged and excluded from comparisons: ${flagged.map(entry => entry.snapshotId).join(', ')}` };
		}
		const firstFrames = new Set((first.snapshot?.documents ?? []).map(d => d.frameId));
		const secondFrames = new Set((second.snapshot?.documents ?? []).map(d => d.frameId));
		const framesDiffer = firstFrames.size !== secondFrames.size || [...firstFrames].some(frameId => !secondFrames.has(frameId));
		if (framesDiffer) {
			return { ok: false, code: 'DOCUMENT_IDENTITY_MISMATCH', reason: 'the two snapshots cover different document identities (frame sets differ) — refusing to compare unrelated documents' };
		}
		return { ok: true, previous: first.snapshot, current: second.snapshot };
	}

	/** Latest + baseline + previous pair for the "current vs baseline" flow. */
	function currentVsBaseline(runId) {
		const entries = list({ runId }).filter(entry => !entry.corrupted && entry.snapshot);
		if (!entries.length) return { ok: false, code: 'NO_SNAPSHOTS', reason: 'no valid snapshots stored for this run' };
		if (entries.length === 1) return { ok: false, code: 'NO_PAIR', reason: 'only one snapshot stored — nothing to compare yet' };
		const baselineEntry = baseline(runId) ?? entries[0];
		const latestEntry = entries[entries.length - 1];
		return { ok: true, previous: baselineEntry.snapshot, current: latestEntry.snapshot };
	}

	function stats() {
		return {
			backend: backend(),
			snapshots: state.snapshots.size,
			diffs: state.diffs.size,
			duplicateSaves: state.duplicateSaves,
			evicted: state.evicted,
			corrupted: state.corruptedCount,
			persistFailures: state.persistFailures.length,
			retentionPerRun: config.retentionPerRun,
		};
	}

	return { save, saveDiff, list, get, history, baseline, listDiffs, getDiff, applyRetention, comparisonPair, currentVsBaseline, stats, contentHashOf };
}

export { DEFAULT_CONFIG as DEFAULT_STORAGE_CONFIG };
