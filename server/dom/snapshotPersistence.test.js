'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runDomSnapshotMonitor } from './snapshotEngine.js';

/** Stub CDP manager returning a protocol-shaped completed snapshot. */
function stubCdp(mutateResult) {
	return {
		send: async () => {
			const result = {
				documents: [{ frameId: 1, documentURL: 0, title: 0, nodes: { parentIndex: [-1], nodeType: [9, 1], nodeName: [0, 2], attributes: [[], [4, 5]] }, layout: { nodeIndex: [1], styles: [[7]], bounds: [[0, 0, 10, 10]] } }],
				strings: ['', 'https://x.test/page', 'BUTTON', 'doc', 'id', 'btn', 'display', 'block'],
			};
			if (mutateResult) mutateResult(result);
			return { status: 'completed', result };
		},
		available: () => true,
	};
}

function stubSession() {
	return { id: 'run-1', projectId: 'P1', runId: 'run-1' };
}

test('repository persistence: persistDomSnapshot receives compressed payloads and returns inserted counts', async () => {
	const persisted = [];
	const repository = {
		persistDomSnapshot: async ({ runId, payload }) => {
			persisted.push({ runId, payload });
			return { snapshotId: payload.snapshotId, inserted: 1 };
		},
		persistDomDiff: async () => ({ inserted: 0, skipped: true, reason: 'no snapshot pair' }),
	};
	const monitor = runDomSnapshotMonitor({
		session: stubSession(),
		runStore: null, // repository wins when no runStore
		bridge: { engine: 'chromium' },
		cdp: stubCdp(),
		page: { url: () => 'https://x.test/page' },
		repository,
	});
	const result = await monitor.captureInitial({ testStep: 'load' });
	assert.equal(result.snapshotStatus, 'completed');
	assert.equal(persisted.length, 1);
	assert.equal(persisted[0].runId, 'run-1');
	// The repository receives the compress() bundle; the snapshotId rides
	// inside payload.payload (the stored shape persistDomSnapshot unwraps).
	assert.equal(persisted[0].payload.payload.snapshotId, result.snapshotId);
	// persist outcome surfaced on the record
	assert.ok(result.persist);
	assert.equal(result.persist.inserted, 1);
});

test('repository failure is honest (persist mode failed), never thrown', async () => {
	const repository = {
		persistDomSnapshot: async () => { throw new Error('pg down'); },
	};
	const monitor = runDomSnapshotMonitor({
		session: stubSession(),
		runStore: null,
		bridge: { engine: 'chromium' },
		cdp: stubCdp(),
		page: { url: () => 'https://x.test/page' },
		repository,
	});
	const result = await monitor.captureInitial({ testStep: 'load' });
	// capture still succeeded in-memory; persistence outcome reports failure
	assert.equal(result.snapshotStatus, 'completed');
	assert.equal(result.persist.mode, 'failed');
	assert.match(result.persist.reason, /pg down/);
});

test('repository persistence takes precedence over runStore when both exist', async () => {
	const repoPersisted = [];
	const commits = [];
	const repository = {
		persistDomSnapshot: async ({ runId, payload }) => {
			repoPersisted.push(payload.snapshotId);
			return { snapshotId: payload.snapshotId, inserted: 1 };
		},
	};
	const store = { commit: async (session, type, payload) => { commits.push(type); return true; } };
	const monitor = runDomSnapshotMonitor({
		session: stubSession(),
		runStore: store,
		bridge: { engine: 'chromium' },
		cdp: stubCdp(),
		page: { url: () => 'https://x.test/page' },
		repository,
	});
	await monitor.captureInitial({ testStep: 'load' });
	assert.equal(repoPersisted.length, 1);
	assert.equal(commits.length, 0); // runStore NOT used when repository present
});

test('diff reports persist through repository.persistDomDiff with run scoping', async () => {
	const diffs = [];
	let mutation = 0;
	const repository = {
		persistDomSnapshot: async ({ payload }) => ({ snapshotId: payload.snapshotId, inserted: 1 }),
		persistDomDiff: async ({ runId, payload }) => {
			diffs.push({ runId, payload });
			return { inserted: 1 };
		},
	};
	const monitor = runDomSnapshotMonitor({
		session: stubSession(),
		runStore: null,
		bridge: { engine: 'chromium' },
		cdp: stubCdp(result => {
			mutation++;
			if (mutation >= 2) result.strings[7] = 'flex';
		}),
		page: { url: () => 'https://x.test/page' },
		repository,
	});
	await monitor.captureInitial({ testStep: 'load' });
	const after = await monitor.captureAfterAction({ action: 'click #btn', testStep: 'step 2' });
	assert.ok(after.comparison);
	assert.equal(diffs.length, 1);
	assert.equal(diffs[0].runId, 'run-1');
	assert.ok(diffs[0].payload.changes?.length > 0 || diffs[0].payload.categoryCounts, 'diff report payload present');
});
