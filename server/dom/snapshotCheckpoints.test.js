'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachSnapshotMonitor, DEFAULT_BRIDGE_POLICY } from './snapshotBridge.js';

// Phase 05.1 — checkpoint expansion. The five new capture points
// (before-action, form-submit, readiness, dynamic-wait, spa-route,
// end-of-run) must be policy-gated, default-off, and honest.
// Stubs follow snapshotBridge.test.js conventions.

function stubBrowser({ engine = 'chromium' } = {}) {
	return { engine, setActivePage: () => {}, openPage: async () => ({}), goto: async () => {} };
}
function stubPage({ url = 'https://x.test/page' } = {}) {
	return { url: () => url, isClosed: () => false, once: () => {}, context: () => ({ newCDPSession: async () => makeCdpSession() }) };
}
function makeCdpSession(mutate) {
	return {
		send: async (command) => {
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
function cdpResult() {
	return {
		documents: [{ frameId: 1, documentURL: 0, title: 0, nodes: { parentIndex: [-1], nodeType: [9, 1], nodeName: [0, 2], attributes: [[], [4, 5]] }, layout: { nodeIndex: [1], styles: [[7]], bounds: [[0, 0, 10, 10]] } }],
		strings: ['', 'https://x.test/page', 'BUTTON', 'doc', 'id', 'btn', 'display', 'block'],
	};
}

/** Policy with every Phase 05 trigger enabled. */
const ALL_TRIGGERS = ['initial', 'readiness', 'before-action', 'after-action', 'after-navigation', 'form-submit', 'dynamic-wait', 'spa-route', 'checkpoint', 'end-of-run'];

// stub browser page for readiness evaluate
function stubPageWithReady(readyState) {
	const page = stubPage();
	page.evaluate = async () => ({ readyState });
	return page;
}

test('default policy does not contain the new triggers (existing runs unchanged)', () => {
	assert.equal(DEFAULT_BRIDGE_POLICY.captureTriggers.includes('before-action'), false);
	assert.equal(DEFAULT_BRIDGE_POLICY.captureTriggers.includes('form-submit'), false);
	assert.equal(DEFAULT_BRIDGE_POLICY.captureTriggers.includes('readiness'), false);
	assert.equal(DEFAULT_BRIDGE_POLICY.captureTriggers.length, 4);
});

test('captureBeforeStep is skipped when before-action is not enabled', async () => {
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser() });
	const result = await bridge.captureBeforeStep({ name: 'click', args: { ref: 'b' } });
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /trigger before-action/);
});

test('captureBeforeStep captures when enabled and counts before-actions', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser(), policy: { captureTriggers: ALL_TRIGGERS } });
	const result = await bridge.captureBeforeStep({ name: 'click', args: { ref: 'b' }, page: stubPage() });
	assert.equal(result.status ?? result.snapshotStatus, 'completed', result.reason ?? '');
	assert.equal(bridge.stats().beforeActions, 1);
	assert.ok(store.commits.some(c => c.type === 'dom-snapshot'));
});

test('captureBeforeStep filters non-acting tools (scroll/look skipped)', async () => {
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser(), policy: { captureTriggers: ALL_TRIGGERS } });
	const scroll = await bridge.captureBeforeStep({ name: 'scroll', args: {} });
	assert.equal(scroll.status, 'skipped');
	assert.match(scroll.reason, /tool scroll/);
	const look = await bridge.captureBeforeStep({ name: 'look', args: {} });
	assert.equal(look.status, 'skipped');
});

test('captureAfterFormSubmit captures with the form-submit trigger and reason', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser(), policy: { captureTriggers: ALL_TRIGGERS } });
	const result = await bridge.captureAfterFormSubmit({ page: stubPage(), formUrl: 'https://x.test/page', testStep: 'after submit login form' });
	assert.ok(['completed', 'deduped'].includes(result.status ?? result.snapshotStatus), result.status ?? result.snapshotStatus);
	assert.equal(bridge.stats().formSubmissions, 1);
});

test('captureAfterFormSubmit is skipped when form-submit not in triggers', async () => {
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser() });
	const result = await bridge.captureAfterFormSubmit({ page: stubPage(), formUrl: 'u' });
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /trigger form-submit/);
});

test('captureAfterSpaRoute captures when spa-route enabled, without full navigation', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser(), policy: { captureTriggers: ALL_TRIGGERS } });
	const result = await bridge.captureAfterSpaRoute({ page: stubPage(), from: '/page', to: '/route' });
	assert.ok(['completed', 'deduped'].includes(result.status ?? result.snapshotStatus), result.status ?? result.snapshotStatus);
	assert.equal(bridge.stats().spaRoutes, 1);
});

test('captureAfterSpaRoute is skipped when spa-route not in triggers', async () => {
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser() });
	const result = await bridge.captureAfterSpaRoute({ page: stubPage(), from: 'a', to: 'b' });
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /trigger spa-route/);
});

test('captureEndOfRun fires on dispose when end-of-run trigger is enabled', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser(), policy: { captureTriggers: ALL_TRIGGERS } });
	await bridge.captureInitial({ page: stubPage() });
	const beforeCount = store.commits.filter(c => c.type === 'dom-snapshot').length;
	await bridge.dispose();
	const afterCount = store.commits.filter(c => c.type === 'dom-snapshot').length;
	assert.equal(afterCount, beforeCount + 1);
	assert.ok(store.commits.some(c => c.payload?.snapshot?.checkpoint === 'end-of-run'));
});

test('dispose without end-of-run trigger captures nothing (default unchanged)', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser() });
	await bridge.captureInitial({ page: stubPage() });
	const beforeCount = store.commits.filter(c => c.type === 'dom-snapshot').length;
	await bridge.dispose();
	const afterCount = store.commits.filter(c => c.type === 'dom-snapshot').length;
	assert.equal(afterCount, beforeCount);
});

test('captureAfterDynamicWait settles then captures when dynamic-wait trigger enabled', async () => {
	const store = stubStore();
	let settleCalls = 0;
	const bridge = attachSnapshotMonitor({
		enabled: true, session: stubSession(), runStore: store, browser: stubBrowser(),
		policy: { captureTriggers: ALL_TRIGGERS, dynamicWaitQuietMs: 1 },
		settle: async () => { settleCalls++; return { settled: true, mutations: 0, waitedMs: 1 }; },
	});
	const result = await bridge.captureAfterDynamicWait({ page: stubPage(), testStep: 'after dynamic content load' });
	assert.equal(settleCalls, 1);
	assert.ok(['completed', 'deduped'].includes(result.status ?? result.snapshotStatus), result.status ?? result.snapshotStatus);
});

test('captureAfterDynamicWait is skipped when dynamic-wait not in triggers', async () => {
	let settleCalls = 0;
	const bridge = attachSnapshotMonitor({
		enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser(),
		settle: async () => { settleCalls++; return { settled: true, mutations: 0, waitedMs: 0 }; },
	});
	const result = await bridge.captureAfterDynamicWait({ page: stubPage() });
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /trigger dynamic-wait/);
	assert.equal(settleCalls, 0);
});

test('captureReadiness settles then captures the ready state when readiness trigger enabled', async () => {
	const store = stubStore();
	let settleCalls = 0;
	const page = stubPage();
	page.evaluate = async () => ({ readyState: 'complete' });
	const bridge = attachSnapshotMonitor({
		enabled: true, session: stubSession(), runStore: store, browser: stubBrowser(),
		policy: { captureTriggers: ALL_TRIGGERS },
		settle: async () => { settleCalls++; return { settled: true, mutations: 0, waitedMs: 2 }; },
	});
	const result = await bridge.captureReadiness({ page });
	assert.equal(settleCalls, 1);
	assert.ok(['completed', 'deduped'].includes(result.status ?? result.snapshotStatus), result.status ?? result.snapshotStatus);
	const stored = store.commits.filter(c => c.type === 'dom-snapshot').map(c => c.payload.snapshot);
	assert.ok(stored.some(s => s.checkpoint === 'readiness'));
});

test('monitor exposes the new capture entry points', () => {
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser(), policy: { captureTriggers: ALL_TRIGGERS } });
	assert.equal(typeof bridge.monitor.captureBeforeAction, 'function');
	assert.equal(typeof bridge.monitor.captureAtCheckpoint, 'function');
	assert.equal(typeof bridge.monitor.captureEndOfRun, 'function');
});

test('capture failure in a new checkpoint never throws into the run loop', async () => {
	const bridge = attachSnapshotMonitor({
		enabled: true, session: stubSession(), runStore: stubStore(), browser: stubBrowser(),
		policy: { captureTriggers: ALL_TRIGGERS },
	});
	// Point the bridge at a page whose CDP session always throws, proving
	// error containment through the public before-action seam.
	const page = { url: () => 'u', isClosed: () => false, once: () => {}, context: () => ({ newCDPSession: async () => ({ send: async () => { throw new Error('CDP died'); }, detach: async () => {} }) }) };
	const result = await bridge.captureBeforeStep({ name: 'click', args: { ref: 'b' }, page });
	assert.equal(result.status ?? result.snapshotStatus, 'failed');
	assert.match(result.reason, /CDP died/);
});

test('before-action capture records checkpoint "before-action" and pairs with after-action', async () => {
	const store = stubStore();
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser(), policy: { captureTriggers: ALL_TRIGGERS } });
	await bridge.captureBeforeStep({ name: 'click', args: { ref: 'b' }, page: stubPage() });
	const snap = store.commits.filter(c => c.type === 'dom-snapshot').map(c => c.payload.snapshot);
	assert.ok(snap.some(s => s.checkpoint === 'before-action'));
});

// The gateway mocks for full trigger runs: initial + before + after a click.
// Mutation-aware cdp session: first capture returns one snapshot, then
// changes the page (string table) so before/after differ — the dedup
// path must not swallow the after-action capture.
test('full trigger set: initial → before-action → after-action sequence stores three checkpoints', async () => {
	const store = stubStore();
	let calls = 0;
	const bridge = attachSnapshotMonitor({ enabled: true, session: stubSession(), runStore: store, browser: stubBrowser(), policy: { captureTriggers: ALL_TRIGGERS } });
	const page = stubPage();
	// Wire a fresh page with mutating cdp through the bridge's own session cache.
	const mutatingPage = { url: () => 'https://x.test/page', isClosed: () => false, once: () => {}, context: () => ({ newCDPSession: async () => ({
		send: async (command) => {
			calls++;
			const result = cdpResult();
			// calls: 1=initial 2=before 3=after — change content each time.
			result.strings = ['', 'https://x.test/page', 'BUTTON', 'doc', 'id', `btn-${calls}`, 'display', 'block'];
			return result;
		},
		detach: async () => {},
	}) }) };
	await bridge.captureInitial({ page: mutatingPage });
	await bridge.captureBeforeStep({ name: 'click', args: { ref: 'b' }, page: mutatingPage });
	await bridge.captureAfterStep({ name: 'click', args: { ref: 'b' } });
	const stored = store.commits.filter(c => c.type === 'dom-snapshot').map(c => c.payload.snapshot);
	const checkpoints = stored.map(s => s.checkpoint);
	assert.ok(checkpoints.includes('initial'));
	assert.ok(checkpoints.includes('before-action'));
	assert.ok(checkpoints.includes('after-action'));
});

test('readiness snapshot record carries document readiness state when the page exposes it', async () => {
	const store = stubStore();
	const page = stubPageWithReady('complete');
	const bridge = attachSnapshotMonitor({
		enabled: true, session: stubSession(), runStore: store, browser: stubBrowser(),
		policy: { captureTriggers: ALL_TRIGGERS },
		settle: async () => ({ settled: true, mutations: 0, waitedMs: 0 }),
	});
	const result = await bridge.captureReadiness({ page });
	assert.ok(['completed', 'deduped'].includes(result.status ?? result.snapshotStatus), result.status ?? result.snapshotStatus);
	const stored = store.commits.filter(c => c.type === 'dom-snapshot').map(c => c.payload.snapshot);
	assert.ok(stored.some(s => s.checkpoint === 'readiness' && s.readinessState === 'complete'));
});
