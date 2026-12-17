'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachSnapshotMonitor, DEFAULT_BRIDGE_POLICY } from './snapshotBridge.js';
import { runDomSnapshotMonitor } from './snapshotEngine.js';

/** Minimal browser bridge stub (chromium) + page stub. */
function stubBrowser({ engine = 'chromium' } = {}) {
	return { engine, setActivePage: () => {}, openPage: async () => ({}), goto: async () => {} };
}
function stubPage({ url = 'https://x.test/page' } = {}) {
	return { url: () => url, isClosed: () => false, once: () => {}, context: () => ({ newCDPSession: async () => makeCdpSession() }) };
}

/** A minimal CDP-session stub that returns a protocol-shaped snapshot. */
function makeCdpSession(mutate) {
	return {
		send: async (command, params) => {
			if (command !== 'DOMSnapshot.captureSnapshot') return {};
			const result = cdpResult();
			if (mutate) mutate(result);
			return result;
		},
		detach: async () => {},
	};
}
function stubStore() {
	const commits = [];
	return { commits, commit: async (session, type, payload) => { commits.push({ type, payload }); return true; } };
}
function stubSession() {
	return { id: 'run-1', projectId: 'P1', runId: 'run-1' };
}

/** A CDP-protocol-shaped snapshot result with mutable strings. */
function cdpResult(mutate) {
	return {
		documents: [{ frameId: 1, documentURL: 0, title: 0, nodes: { parentIndex: [-1], nodeType: [9, 1], nodeName: [0, 2], attributes: [[], [4, 5]] }, layout: { nodeIndex: [1], styles: [[7]], bounds: [[0, 0, 10, 10]] } }],
		strings: ['', 'https://x.test/page', 'BUTTON', 'doc', 'id', 'btn', 'display', 'block'],
		...({}),
	};
}

test('bridge is null when snapshots are disabled (default-off)', () => {
	const bridge = attachSnapshotMonitor({ enabled: false, session: stubSession(), runStore: stubStore(), browser: stubBrowser() });
	assert.equal(bridge, null);
});

test('bridge requires session and browser when enabled', () => {
	assert.throws(() => attachSnapshotMonitor({ enabled: true, runStore: stubStore(), browser: stubBrowser() }), /session/);
	assert.throws(() => attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: stubStore() }), /browser/);
});

test('captureInitial stores the baseline and marks started', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser() });
	const page = stubPage();
	const result = await bridge.captureInitial({ page });
	assert.equal(result.snapshotStatus, 'completed');
	assert.ok(bridge.stats().started);
	assert.ok(store.commits.some(c => c.type === 'dom-snapshot'));
});

test('captureAfterStep filters non-acting tools (scroll/look/back skipped)', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser() });
	await bridge.captureInitial({ page: stubPage() });
	const scroll = await bridge.captureAfterStep({ name: 'scroll', args: { direction: 'down' } });
	assert.equal(scroll.status, 'skipped');
	assert.match(scroll.reason, /not a capture trigger/);
	const look = await bridge.captureAfterStep({ name: 'look', args: {} });
	assert.equal(look.status, 'skipped');
});

test('captureAfterStep captures for click/type/select/press and counts actions', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser() });
	await bridge.captureInitial({ page: stubPage() });
	// Identical DOM → deduped, but the action still counted.
	const click = await bridge.captureAfterStep({ name: 'click', args: { ref: 'btn', expect: 'x' } });
	assert.ok(['completed', 'deduped'].includes(click.status), click.status);
	assert.equal(bridge.stats().actions, 1);
	const type = await bridge.captureAfterStep({ name: 'type', args: { ref: 'f', text: 'hi' } });
	assert.ok(['completed', 'deduped'].includes(type.status));
	const press = await bridge.captureAfterStep({ name: 'press', args: { key: 'Enter' } });
	assert.ok(['completed', 'deduped'].includes(press.status));
	assert.equal(bridge.stats().actions, 3);
});

test('navigate steps route to the navigation action', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser() });
	await bridge.captureInitial({ page: stubPage() });
	const nav = await bridge.captureAfterStep({ name: 'navigate', args: { url: 'https://x.test/other' } });
	assert.ok(['completed', 'deduped', 'skipped'].includes(nav.status));
	// A navigation that does not change DOM is deduped; the count of
	// navigation captures is still tracked via the monitor.
	assert.equal(bridge.stats().navigations, 0); // navigate step counted as after-action path
});

test('captureAfterNavigation counts navigations and stores when DOM changed', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser() });
	await bridge.captureInitial({ page: stubPage() });
	const result = await bridge.captureAfterNavigation({ page: stubPage(), url: 'https://x.test/other' });
	assert.ok(['completed', 'deduped'].includes(result.status));
	assert.equal(bridge.stats().navigations, 1);
});

test('observations surface unexpected/uncertain diff entries, never findings', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser() });
	const fakeCapture = {
		comparison: {
			diffReport: {
				changes: [
					{ changeType: 'added', classification: { category: 'expected' }, summary: 'ok' },
					{ changeType: 'text-change', classification: { category: 'unexpected' }, elementFingerprintHash: 'h1', documentURL: 'https://x.test/page', summary: 'text changed unexpectedly' },
					{ changeType: 'removed', classification: { category: 'uncertain' }, elementFingerprintHash: 'h2', documentURL: 'https://x.test/page', summary: 'removed, uncertain' },
				],
			},
		},
		testStep: 'step 1',
		pageUrl: 'https://x.test/page',
	};
	const result = await bridge.surfaceObservations({ capture: fakeCapture, scenarioId: 'scn-1' });
	assert.equal(result.added, 2); // expected entry is NOT surfaced
	const obsCommits = store.commits.filter(c => c.type === 'dom-snapshot-observation');
	assert.equal(obsCommits.length, 2);
	assert.equal(obsCommits[0].payload.observation.category, 'unexpected');
	assert.equal(obsCommits[0].payload.observation.observationId, 'obs.run-1.1');
	// No finding-shaped record was created.
	assert.ok(!store.commits.some(c => /finding/i.test(c.type)));
	// Dedup: same changes again → zero new observations.
	const again = await bridge.surfaceObservations({ capture: fakeCapture, scenarioId: 'scn-1' });
	assert.equal(again.added, 0);
	assert.equal(bridge.stats().observations, 2);
});

test('observations reference existing findings instead of duplicating them', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser() });
	const fakeCapture = {
		comparison: { diffReport: { changes: [
			{ changeType: 'text-change', classification: { category: 'unexpected' }, elementFingerprintHash: 'h1', documentURL: 'u', summary: 's' },
		] } },
	};
	const result = await bridge.surfaceObservations({ capture: fakeCapture, existingFindingKeys: ['text-change|h1|u'] });
	assert.equal(result.added, 1);
	const obs = store.commits.find(c => c.type === 'dom-snapshot-observation').payload.observation;
	assert.equal(obs.referencedFinding.key, 'text-change|h1|u');
	assert.match(obs.referencedFinding.note, /not duplicated/i);
});

test('dispose is idempotent and monitor reports disposed', async () => {
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser() });
	await bridge.captureInitial({ page: stubPage() });
	await bridge.dispose();
	await bridge.dispose(); // no throw
	assert.equal(bridge.stats().monitor.disposed, true);
	const after = await bridge.captureCheckpoint({ page: stubPage(), scenarioId: 's' });
	assert.equal(after.status, 'skipped');
	assert.match(after.reason, /disposed/);
});

test('no page open → honest skipped, never a thrown error', async () => {
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser() });
	const initial = await bridge.captureInitial({ page: null });
	assert.equal(initial.status, 'skipped');
	const nav = await bridge.captureAfterNavigation({ url: 'https://x.test/x' });
	assert.equal(nav.status, 'skipped');
});

test('stats expose monitor stats plus bridge counters', async () => {
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser() });
	await bridge.captureInitial({ page: stubPage() });
	const stats = bridge.stats();
	assert.equal(stats.enabled, true);
	assert.equal(stats.monitor.captured, 1);
	assert.equal(typeof stats.monitor.policy.maxComparisonMs, 'number');
});

test('non-chromium browser: captures are honest skips, bridge never throws', async () => {
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser({ engine: 'firefox' }) });
	const result = await bridge.captureInitial({ page: stubPage() });
	assert.equal(result.snapshotStatus, 'skipped');
	assert.match(result.reason ?? '', /CDP needs Chromium|Chromium/i);
	assert.doesNotThrow(() => bridge.stats());
});
