/**
 * Edge Phase 05 tests — snapshot history, baseline & storage (ticket #24477).
 * EDGE-INT-003 (history stored/retrieved) plus the storage integrity matrix.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeSnapshotStorage, DEFAULT_STORAGE_CONFIG } from './snapshotStorage.js';

/** Minimal runStore seam (local mode). */
function fakeRunStore({ failOn = null } = {}) {
	const commits = [];
	return {
		commits,
		async commit(session, kind, payload) {
			if (failOn === kind) throw new Error(`simulated persistence failure for ${kind}`);
			commits.push({ session, kind, payload });
		},
	};
}

/** Minimal repository seam (postgres mode). */
function fakeRepository({ failOn = null } = {}) {
	const saved = [];
	return {
		saved,
		async persistDomSnapshot({ runId, payload }) {
			if (failOn === 'snapshot') throw new Error('db unavailable');
			saved.push({ kind: 'dom-snapshot', runId, payload });
		},
		async persistDomDiff({ runId, payload }) {
			if (failOn === 'diff') throw new Error('db unavailable');
			saved.push({ kind: 'dom-diff', runId, payload });
		},
	};
}

function makeSnapshot({ snapshotId, runId = 'run-1', elements, contentHash, captureTrigger = 'manual', sequenceNumber = 1, status = 'completed' } = {}) {
	return {
		snapshotId,
		runId,
		sequenceNumber,
		snapshotStatus: status,
		captureTrigger,
		timestamp: new Date().toISOString(),
		pageUrl: 'https://example.test/page',
		executionId: 'exec-1',
		approxBytes: 512,
		contentHash,
		documents: [{
			frameId: 'main',
			documentURL: 'https://example.test/page',
			elements: elements ?? [
				{ nodeIndex: 0, nodeName: 'HTML', nodeType: 1, parentIndex: null, attributes: {} },
				{ nodeIndex: 1, nodeName: 'BUTTON', nodeType: 1, parentIndex: 0, attributes: { id: 'btn' }, textValue: 'Go' },
			],
		}],
	};
}

describe('EDGE-SNP-STORE · snapshot storage (dual-store pattern)', () => {

	test('history stored and retrieved in chronological order (EDGE-INT-003)', async () => {
		const runStore = fakeRunStore();
		const storage = createEdgeSnapshotStorage({ runStore });
		const session = { id: 'sess-1', runId: 'run-1' };
		await storage.save({ session, snapshot: makeSnapshot({ snapshotId: 's1', sequenceNumber: 1, captureTrigger: 'initial', contentHash: 'a'.repeat(32) }) });
		await storage.save({ session, snapshot: makeSnapshot({ snapshotId: 's2', sequenceNumber: 2, contentHash: 'b'.repeat(32) }) });
		await storage.save({ session, snapshot: makeSnapshot({ snapshotId: 's3', sequenceNumber: 3, contentHash: 'c'.repeat(32) }) });
		const history = storage.history({ runId: 'run-1' });
		assert.equal(history.length, 3);
		assert.deepEqual(history.map(entry => entry.snapshotId), ['s1', 's2', 's3']);
		assert.equal(history[0].snapshot.captureTrigger, 'initial');
		// Local-mode commit surface: same checkpoint kind as Safari.
		assert.equal(runStore.commits.length, 3);
		assert.ok(runStore.commits.every(commit => commit.kind === 'dom-snapshot'));
		assert.equal(runStore.commits[0].payload.snapshot.browser, 'Microsoft Edge');
	});

	test('baseline selection: initial trigger snapshot becomes the baseline', async () => {
		const storage = createEdgeSnapshotStorage({ runStore: fakeRunStore() });
		const session = { id: 'sess-1', runId: 'run-1' };
		await storage.save({ session, snapshot: makeSnapshot({ snapshotId: 's1', sequenceNumber: 1, captureTrigger: 'initial', contentHash: 'a'.repeat(32) }) });
		await storage.save({ session, snapshot: makeSnapshot({ snapshotId: 's2', sequenceNumber: 2, contentHash: 'b'.repeat(32) }) });
		const baseline = storage.baseline('run-1');
		assert.equal(baseline.snapshotId, 's1');
		assert.equal(baseline.baseline, true);
		const pair = storage.currentVsBaseline('run-1');
		assert.ok(pair.ok);
		assert.equal(pair.previous.snapshotId, 's1');
		assert.equal(pair.current.snapshotId, 's2');
	});

	test('duplicate prevention: identical content hash stored once with honest duplicate status', async () => {
		const runStore = fakeRunStore();
		const storage = createEdgeSnapshotStorage({ runStore });
		const session = { id: 'sess-1', runId: 'run-1' };
		const first = await storage.save({ session, snapshot: makeSnapshot({ snapshotId: 's1', sequenceNumber: 1, contentHash: 'same'.padEnd(32, '0') }) });
		const second = await storage.save({ session, snapshot: makeSnapshot({ snapshotId: 's2', sequenceNumber: 2, contentHash: 'same'.padEnd(32, '0') }) });
		assert.equal(first.status, 'stored');
		assert.equal(second.status, 'duplicate');
		assert.equal(second.snapshotId, 's1');
		assert.equal(runStore.commits.length, 1, 'only the first capture persisted');
		assert.equal(storage.stats().duplicateSaves, 1);
	});

	test('FIFO retention evicts oldest and removes dependent diffs — no orphans', async () => {
		const storage = createEdgeSnapshotStorage({ runStore: fakeRunStore(), config: { retentionPerRun: 3 } });
		const session = { id: 'sess-1', runId: 'run-1' };
		for (let i = 1; i <= 5; i++) {
			await storage.save({ session, snapshot: makeSnapshot({ snapshotId: `s${i}`, sequenceNumber: i, contentHash: String(i).repeat(32) }) });
		}
		// Diff references the oldest pair (s1 → s2) — must be evicted with them.
		await storage.saveDiff({ session, snapshotId: 's2', previousSnapshotId: 's1', report: { diffId: 'd1', executionId: 'exec-1' } });
		const result = storage.applyRetention('run-1');
		assert.equal(result.evicted, 2);
		assert.deepEqual(result.evictedSnapshots, ['s1', 's2']);
		assert.deepEqual(result.evictedDiffs, ['diff-s2<-s1']);
		const history = storage.history({ runId: 'run-1' });
		assert.deepEqual(history.map(entry => entry.snapshotId), ['s3', 's4', 's5']);
		assert.equal(storage.getDiff('diff-s2<-s1'), null, 'no orphan diff survives its snapshots');
		// Evicted snapshot pair no longer comparable — honest refusal naming eviction.
		const pair = storage.comparisonPair('s1', 's2');
		assert.equal(pair.ok, false);
		assert.equal(pair.code, 'SNAPSHOT_NOT_FOUND');
		assert.match(pair.reason, /evicted by retention/);
	});

	test('corrupted snapshot is flagged, excluded from comparisons, never silently dropped', async () => {
		const storage = createEdgeSnapshotStorage({ runStore: fakeRunStore() });
		const session = { id: 'sess-1', runId: 'run-1' };
		await storage.save({ session, snapshot: makeSnapshot({ snapshotId: 's1', sequenceNumber: 1, contentHash: 'a'.repeat(32) }) });
		const broken = makeSnapshot({ snapshotId: 's2', sequenceNumber: 2, contentHash: 'b'.repeat(32) });
		delete broken.documents; // structural corruption
		const outcome = await storage.save({ session, snapshot: broken });
		assert.equal(outcome.status, 'stored-corrupted');
		assert.ok(outcome.validationErrors.length > 0);
		const history = storage.history({ runId: 'run-1' });
		assert.equal(history.length, 2, 'still retrievable — flagged, not dropped');
		assert.equal(history[1].corrupted, true);
		const pair = storage.comparisonPair('s1', 's2');
		assert.equal(pair.ok, false);
		assert.equal(pair.code, 'SNAPSHOT_CORRUPTED');
		// The healthy snapshot remains comparable with itself.
		const selfPair = storage.comparisonPair('s1', 's1');
		assert.ok(selfPair.ok);
	});

	test('persistence failure: in-memory copy survives, failure surfaced honestly', async () => {
		const storage = createEdgeSnapshotStorage({ runStore: fakeRunStore({ failOn: 'dom-snapshot' }) });
		const session = { id: 'sess-1', runId: 'run-1' };
		const outcome = await storage.save({ session, snapshot: makeSnapshot({ snapshotId: 's1', contentHash: 'a'.repeat(32) }) });
		assert.equal(outcome.status, 'stored-with-failure');
		assert.equal(outcome.persistFailed, true);
		assert.match(outcome.persistFailureReason, /persistence failure/);
		assert.ok(storage.get('s1')?.snapshot, 'in-memory copy survives the persist failure');
		assert.equal(storage.stats().persistFailures, 1);
	});

	test('postgres backend routes to repository with Edge identity', async () => {
		const repository = fakeRepository();
		const storage = createEdgeSnapshotStorage({ repository });
		const session = { id: 'sess-1', runId: 'run-1' };
		await storage.save({ session, snapshot: makeSnapshot({ snapshotId: 's1', contentHash: 'a'.repeat(32) }) });
		await storage.saveDiff({ session, snapshotId: 's1', previousSnapshotId: null, report: { executionId: 'e1' } });
		assert.equal(repository.saved.length, 2);
		assert.equal(repository.saved[0].kind, 'dom-snapshot');
		assert.equal(repository.saved[0].payload.browser, 'Microsoft Edge');
		assert.equal(repository.saved[1].kind, 'dom-diff');
		assert.equal(storage.stats().backend, 'postgres');
	});

	test('cross-document guard: different frame sets refuse comparison (no fabricated diff)', async () => {
		const storage = createEdgeSnapshotStorage({ runStore: fakeRunStore() });
		const session = { id: 'sess-1', runId: 'run-1' };
		const snapMain = makeSnapshot({ snapshotId: 'sa', contentHash: 'a'.repeat(32) });
		const snapTwoFrames = makeSnapshot({ snapshotId: 'sb', contentHash: 'b'.repeat(32) });
		snapTwoFrames.documents = [...snapMain.documents, { frameId: 'child-1', documentURL: 'x', elements: [] }];
		await storage.save({ session, snapshot: snapMain });
		await storage.save({ session, snapshot: snapTwoFrames });
		const pair = storage.comparisonPair('sa', 'sb');
		assert.equal(pair.ok, false);
		assert.equal(pair.code, 'DOCUMENT_IDENTITY_MISMATCH');
	});

	test('missing backend throws an honest construction error', () => {
		assert.throws(() => createEdgeSnapshotStorage({}), /needs a runStore/i);
	});

	test('default config: retention 50 (Safari-mirrored)', () => {
		assert.equal(DEFAULT_STORAGE_CONFIG.retentionPerRun, 50);
	});
});
