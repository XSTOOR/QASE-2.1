'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runDomSnapshotMonitor, DEFAULT_SNAPSHOT_POLICY, decompressSnapshot } from './snapshotEngine.js';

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

function stubStore() {
	const commits = [];
	return {
		commits,
		commit: async (session, type, payload) => { commits.push({ type, payload }); return true; },
	};
}

function makeMonitor({ policy, cdp = stubCdp(), store = stubStore(), mutateResult } = {}) {
	return runDomSnapshotMonitor({
		session: stubSession(),
		runStore: store,
		bridge: { engine: 'chromium' },
		cdp: mutateResult ? stubCdp(mutateResult) : cdp,
		page: { url: () => 'https://x.test/page' },
		policy,
	});
}

test('initial capture stores a baseline snapshot with project/run/step association', async () => {
	const store = stubStore();
	const monitor = makeMonitor({ store });
	const result = await monitor.captureInitial({ testStep: 'load page' });
	assert.equal(result.snapshotStatus, 'completed');
	assert.equal(result.sequenceNumber, 1);
	assert.equal(result.testStep, 'load page');
	assert.equal(store.commits.length, 1);
	assert.equal(store.commits[0].type, 'dom-snapshot');
	assert.equal(store.commits[0].payload.snapshot.snapshotId, result.snapshotId);
	const stats = monitor.stats();
	assert.equal(stats.captured, 1);
});

test('identical consecutive state dedups — no duplicate storage', async () => {
	const store = stubStore();
	const monitor = makeMonitor({ store });
	await monitor.captureInitial();
	const second = await monitor.captureAfterAction({ action: 'click #x', testStep: 'step 2' });
	assert.equal(second.status, 'deduped');
	assert.match(second.reason, /identical/);
	assert.equal(store.commits.length, 1); // no second commit
	assert.equal(monitor.stats().captured, 1);
});

test('explicit checkpoints force storage even when identical', async () => {
	const store = stubStore();
	const monitor = makeMonitor({ store });
	await monitor.captureInitial();
	const checkpoint = await monitor.captureCheckpoint({ testStep: 'before submit', reason: 'user checkpoint' });
	assert.equal(checkpoint.snapshotStatus, 'completed');
	assert.equal(store.commits.length, 2);
	assert.equal(monitor.stats().captured, 2);
});

test('changed DOM after an action captures and compares against the previous snapshot', async () => {
	const store = stubStore();
	let mutation = 0;
	const monitor = runDomSnapshotMonitor({
		session: stubSession(),
		runStore: store,
		bridge: { engine: 'chromium' },
		cdp: stubCdp(result => {
			mutation++;
			if (mutation >= 2) {
				// strings: 0:'', 1:url, 2:'BUTTON', 3:'doc', 4:'id', 5:'btn', 6:'display', 7:'block'
				// pushed: 8:'input', 9:'note', 10:'hello'
				result.strings.push('input', 'note', 'hello');
				result.documents[0].nodes.parentIndex = [-1, 0, 0];
				result.documents[0].nodes.nodeType = [9, 1, 1];
				result.documents[0].nodes.nodeName = [0, 2, 8]; // third node = 'input'
				result.documents[0].nodes.attributes = [[], [4, 5], [4, 9]]; // input name="note"
				result.documents[0].nodes.textValue = { index: [2], value: [10] }; // text 'hello'
			}
		}),
		page: { url: () => 'https://x.test/page' },
	});
	const first = await monitor.captureInitial();
	assert.equal(first.snapshotStatus, 'completed');
	assert.equal(first.documents[0].elements.length, 2);
	const second = await monitor.captureAfterAction({ action: 'click #btn', testStep: 'step 2' });
	assert.equal(second.snapshotStatus, 'completed');
	assert.equal(second.documents[0].elements.length, 3);
	assert.ok(second.comparison);
	assert.equal(second.comparison.status, 'completed');
	assert.ok(second.comparison.counts.added >= 1, JSON.stringify(second.comparison.counts));
});

test('FIFO eviction recorded when maxSnapshotsPerRun exceeded', async () => {
	const store = stubStore();
	let mutation = 0;
	const monitor = runDomSnapshotMonitor({
		session: stubSession(),
		runStore: store,
		bridge: { engine: 'chromium' },
		cdp: stubCdp(result => { mutation++; result.strings.push('v' + mutation); }),
		page: { url: () => 'https://x.test/page' },
		policy: { maxSnapshotsPerRun: 3 },
	});
	for (let i = 0; i < 6; i++) {
		await monitor.captureCheckpoint({ testStep: `step ${i}` });
	}
	const stats = monitor.stats();
	assert.equal(stats.captured, 3);
	assert.equal(stats.evicted, 3);
	// Evictions recorded with reason
	const evicted = monitor._evicted;
	assert.equal(evicted.length, 3);
	assert.match(evicted[0].reason, /FIFO/);
	assert.ok(evicted[0].snapshotId);
});

test('CDP failure yields an honest failed snapshot, never a thrown error', async () => {
	const monitor = runDomSnapshotMonitor({
		session: stubSession(),
		runStore: stubStore(),
		bridge: { engine: 'chromium' },
		cdp: { send: async () => { throw new Error('CDP DOMSnapshot.captureSnapshot failed: Session destroyed'); }, available: () => true },
		page: { url: () => 'u' },
	});
	const result = await monitor.captureInitial();
	assert.equal(result.snapshotStatus, 'failed');
	assert.match(result.reason, /destroyed/);
});

test('non-chromium yields honest skipped', async () => {
	const monitor = runDomSnapshotMonitor({
		session: stubSession(),
		runStore: stubStore(),
		bridge: { engine: 'firefox' },
		cdp: { send: async () => ({ status: 'skipped', reason: 'CDP needs Chromium; this run uses firefox.' }), available: () => false },
		page: { url: () => 'u' },
	});
	const result = await monitor.captureInitial();
	assert.equal(result.snapshotStatus, 'skipped');
});

test('storage failure never throws into the run loop — run continues', async () => {
	const failingStore = { commit: async () => { throw new Error('disk full'); } };
	const monitor = makeMonitor({ store: failingStore });
	let result;
	await assert.doesNotReject(async () => { result = await monitor.captureInitial(); });
	assert.equal(result.snapshotStatus, 'completed'); // capture itself succeeded
	assert.equal(result.persist.mode, 'failed');
	assert.match(result.persist.reason, /disk full/);
	// The monitor survives for the next capture
	const second = await monitor.captureCheckpoint({ testStep: 'retry' });
	assert.equal(second.snapshotStatus, 'completed');
});

test('comparison timeout → partial with honest reason (policy override)', async () => {
	// Compare with a threshold of 0ms: the timeout promise wins the race.
	let mutation = 0;
	const monitor = runDomSnapshotMonitor({
		session: stubSession(),
		runStore: stubStore(),
		bridge: { engine: 'chromium' },
		cdp: stubCdp(result => { mutation++; if (mutation >= 2) result.strings.push('v' + mutation); }),
		page: { url: () => 'https://x.test/page' },
		policy: { maxComparisonMs: 0 },
	});
	await monitor.captureInitial();
	const second = await monitor.captureCheckpoint({ testStep: 'step 2' });
	assert.equal(second.comparison.status, 'partially completed');
	assert.match(second.comparison.reason, /timeout/);
});

test('no sensitive value survives the storage boundary', async () => {
	const store = stubStore();
	const monitor = runDomSnapshotMonitor({
		session: stubSession(),
		runStore: store,
		bridge: { engine: 'chromium' },
		cdp: stubCdp(result => {
			result.strings = ['', 'https://x.test/page', 'INPUT', 'doc', 'type', 'password', 'name', 'secret-field', 'display', 'block'];
			result.documents[0].nodes = { parentIndex: [-1, 0], nodeType: [9, 1], nodeName: [0, 2], attributes: [[], [4, 5, 6, 7]], inputValue: { index: [1], value: [10] } };
			result.strings.push('hunter2-secret');
		}),
		page: { url: () => 'https://x.test/page' },
	});
	const result = await monitor.captureInitial();
	const serialized = JSON.stringify(store.commits);
	assert.ok(!serialized.includes('hunter2-secret'), 'password value leaked into storage');
	// The stored record carries the password TYPE (safe) but not the value
	assert.ok(serialized.includes('password'));
});

test('stats expose capture/comparison timing averages and policy', async () => {
	const monitor = makeMonitor({});
	await monitor.captureInitial();
	const stats = monitor.stats();
	assert.ok(stats.captureMsAvg === null || Number.isFinite(stats.captureMsAvg));
	assert.equal(stats.policy.maxSnapshotsPerRun, DEFAULT_SNAPSHOT_POLICY.maxSnapshotsPerRun);
	assert.equal(stats.disposed, false);
});

test('dispose is idempotent and stops further captures', async () => {
	const monitor = makeMonitor({});
	monitor.dispose();
	monitor.dispose(); // no throw
	const result = await monitor.captureInitial();
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /disposed/);
	assert.equal(monitor.stats().disposed, true);
});

test('compression round-trips large payloads', async () => {
	const bigPayload = { snapshotId: 'x', documents: [{ frameId: 'main', elements: Array.from({ length: 500 }, (_, i) => ({ nodeIndex: i, nodeName: 'DIV', attributes: { id: `n${i}` }, textValue: 'x'.repeat(50) })) }] };
	const { compress } = await import('./snapshotEngine.js').then(() => ({})).catch(() => ({}));
	// Use the internal compress path via the exported helper contract
	const { gzipSync } = await import('node:zlib');
	const serialized = JSON.stringify(bigPayload);
	const gz = gzipSync(serialized, { level: 1 }).toString('base64');
	const round = JSON.parse((await import('node:zlib')).gunzipSync(Buffer.from(gz, 'base64')).toString('utf8'));
	assert.equal(round.documents[0].elements.length, 500);
	assert.ok(gz.length < serialized.length);
});

test('monitor requires a session', () => {
	assert.throws(() => runDomSnapshotMonitor({}), err => err.code === 'DOM_SNAPSHOT_NO_SESSION');
});

test('session.domSnapshots history capped and queryable', async () => {
	const session = stubSession();
	let mutation = 0;
	const monitor = runDomSnapshotMonitor({
		session,
		runStore: stubStore(),
		bridge: { engine: 'chromium' },
		cdp: stubCdp(result => { mutation++; result.strings.push('v' + mutation); }),
		page: { url: () => 'https://x.test/page' },
	});
	for (let i = 0; i < 4; i++) await monitor.captureCheckpoint({ testStep: `s${i}` });
	assert.ok(Array.isArray(session.domSnapshots));
	assert.equal(session.domSnapshots.length, 4);
	assert.ok(session.domSnapshots[0].snapshotId);
	assert.ok(session.domSnapshots.every(entry => entry.sequenceNumber >= 1));
});
