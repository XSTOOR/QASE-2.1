/**
 * CDP consolidation adapter tests (DOM Intelligence Engine Phase 2, ticket #22033).
 *
 * The adapter in server/dom/cdp.js routes commands and subscriptions through
 * bridge.cdp (the Phase 2 connection manager) when present, and falls back to
 * the legacy self-managed sessions otherwise. Both paths must produce the
 * same coded-result shape.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCdpManager } from './cdp.js';

/** A minimal fake page whose context hands out fake CDPSessions. */
function fakePage({ session: cdp = { send: async () => ({ ok: true }), on: () => {}, off: () => {}, detach: async () => {} } } = {}) {
	return { closed: false, once: () => {}, context: () => ({ newCDPSession: async () => cdp }) };
}

/** A minimal fake Phase 2 manager (bridge.cdp shape). */
function fakeExternal({ fail = false, subscribeThrows = false } = {}) {
	const subscribed = [];
	const removed = [];
	return {
		subscribed,
		removed,
		sendCommand: async (page, method, params) => {
			if (fail) throw Object.assign(new Error('boom from external'), { code: 'X' });
			return { echoed: method, params };
		},
		subscribeToEvents: (page, event, handler) => {
			if (subscribeThrows) throw new Error('no session for that page');
			subscribed.push({ event, handler });
			return { subscribed: true };
		},
		removeEventListeners: (page, event, handler) => {
			removed.push({ event, handler });
			return true;
		},
	};
}

test('adapter: no bridge.cdp → legacy self-managed session path', async () => {
	const cdp = { send: async (m, p) => ({ legacy: true, m }), on: () => {}, off: () => {}, detach: async () => {} };
	const page = fakePage({ session: cdp });
	const bridge = { engine: 'chromium' };
	const manager = createCdpManager({ bridge });
	const result = await manager.send(page, 'DOM.getDocument', {});
	assert.equal(result.status, 'completed');
	assert.deepEqual(result.result, { legacy: true, m: 'DOM.getDocument' });
	await manager.dispose();
});

test('adapter: bridge.cdp present → commands route through the external manager', async () => {
	const external = fakeExternal();
	const bridge = { engine: 'chromium', cdp: external };
	const manager = createCdpManager({ bridge });
	const page = fakePage();
	const result = await manager.send(page, 'DOM.getDocument', { depth: 1 });
	assert.equal(result.status, 'completed');
	assert.deepEqual(result.result, { echoed: 'DOM.getDocument', params: { depth: 1 } });
	// The legacy layer must NOT have opened its own session for the page.
	assert.equal(manager.size(), 0);
	await manager.dispose();
});

test('adapter: external command failure → coded failed result, never a throw', async () => {
	const external = fakeExternal({ fail: true });
	const bridge = { engine: 'chromium', cdp: external };
	const manager = createCdpManager({ bridge });
	const result = await manager.send(fakePage(), 'DOM.getDocument');
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /boom from external/);
	assert.ok(result.code);
	await manager.dispose();
});

test('adapter: subscribe routes through the external manager and unsubscribe removes it', async () => {
	const external = fakeExternal();
	const bridge = { engine: 'chromium', cdp: external };
	const manager = createCdpManager({ bridge });
	const page = fakePage();
	const handler = () => {};
	assert.equal(manager.subscribe(page, 'Animation.animationStarted', handler), true);
	assert.equal(external.subscribed.length, 1);
	assert.equal(external.subscribed[0].event, 'Animation.animationStarted');
	manager.unsubscribe(page, 'Animation.animationStarted', handler);
	assert.equal(external.removed.length, 1);
	await manager.dispose();
});

test('adapter: subscribe falls back to legacy when the external layer refuses the page', async () => {
	const external = fakeExternal({ subscribeThrows: true });
	const cdp = {
		send: async () => ({}),
		on: (event, handler) => { cdp.listeners ??= []; cdp.listeners.push({ event, handler }); },
		off: () => {},
		detach: async () => {},
	};
	const page = fakePage({ session: cdp });
	const bridge = { engine: 'chromium', cdp: external };
	const manager = createCdpManager({ bridge });
	const handler = () => {};
	assert.equal(manager.subscribe(page, 'Log.entryAdded', handler), true);
	// The subscription only lands when a session opens; force one via send.
	// (Send routes through the external manager, so open the session first
	// via a direct call on the legacy path.)
	const session = await manager.session(page);
	assert.ok(session.send, 'legacy session opened for the fallback subscription');
	await manager.dispose();
});

test('adapter: dispose removes external subscriptions but never touches external sessions', async () => {
	const external = fakeExternal();
	const bridge = { engine: 'chromium', cdp: external };
	const manager = createCdpManager({ bridge });
	const page = fakePage();
	const handler = () => {};
	manager.subscribe(page, 'Network.requestWillBeSent', handler);
	await manager.dispose();
	assert.equal(external.removed.length, 1);
	// A second dispose is a no-op.
	await manager.dispose();
	assert.equal(external.removed.length, 1);
});

test('adapter: non-Chromium engine → honest skip even with an external manager present', async () => {
	const external = fakeExternal();
	const bridge = { engine: 'firefox', cdp: external };
	const manager = createCdpManager({ bridge });
	const result = await manager.send(fakePage(), 'DOM.getDocument');
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /Chromium/);
	assert.equal(manager.subscribe(fakePage(), 'Log.entryAdded', () => {}), false);
	await manager.dispose();
});
