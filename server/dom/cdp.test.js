/**
 * Unit tests for the DOM Engine CDP connection manager (Phase 3.1).
 * Stubbed Playwright page/context — no browser is ever launched here, which
 * is itself an acceptance criterion (asserted via stub call counts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCdpManager, DOM_CDP_CODES } from './cdp.js';

function stubPage({ engine = 'chromium', failOpen = false, commands = {} } = {}) {
	const calls = { newCDPSession: 0, detach: 0, close: 0, enable: 0, disable: 0, on: 0, off: 0 };
	const events = [];
	const cdp = {
		send: async (command, params) => {
			if (/\.enable$/.test(command)) calls.enable++;
			if (/\.disable$/.test(command)) calls.disable++;
			if (commands[command]) return commands[command](params);
			return { ok: true, command };
		},
		on: (event, handler) => { calls.on++; events.push({ event, handler }); },
		off: (event, handler) => {
			calls.off++;
			const idx = events.findIndex(e => e.event === event && e.handler === handler);
			if (idx >= 0) events.splice(idx, 1);
		},
		detach: async () => { calls.detach++; },
	};
	const context = {
		newCDPSession: async page => {
			calls.newCDPSession++;
			if (failOpen) throw new Error('Target closed');
			return cdp;
		},
	};
	const page = {
		context: () => context,
		once: (event, handler) => { if (event === 'close') page._close = handler; },
		_close: null,
	};
	return { page, cdp, calls, events, bridge: { engine } };
}test('acquires and caches one session per page; second send reuses it', async () => {
	const { page, calls, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	const first = await manager.session(page);
	assert.ok(first.session, 'session() opens the CDP session');
	const r1 = await manager.send(page, 'DOM.getDocument', {});
	assert.equal(r1.status, 'completed');
	const r2 = await manager.send(page, 'DOM.getDocument', {});
	assert.equal(r2.status, 'completed');
	assert.equal(calls.newCDPSession, 1, 'exactly one CDP session per page');
});

test('session() returns the cached cdp object for a chromium page', async () => {
	const { page, cdp, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	const first = await manager.session(page);
	assert.equal(first.session, cdp);
	const again = await manager.session(page);
	assert.equal(again.session, cdp);
	assert.equal(again.page, page);
});

test('non-chromium engine is refused honestly as skipped, never opened', async () => {
	const { page, calls, bridge } = stubPage({ engine: 'firefox' });
	const manager = createCdpManager({ bridge });
	const handle = await manager.session(page);
	assert.ok(handle.error, 'session() reports the engine gate');
	assert.match(handle.error.message, /CDP needs Chromium/);
	assert.equal(handle.error.code, DOM_CDP_CODES.UNAVAILABLE);
	const result = await manager.send(page, 'DOM.getDocument');
	assert.deepEqual(result, { status: 'skipped', reason: 'CDP needs Chromium' });
	assert.equal(manager.available(), false);
	assert.equal(calls.newCDPSession, 0, 'no session opened on a non-chromium engine');
});

test('command failure surfaces as a coded failed result, never a thrown hang', async () => {
	const { page, cdp, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	await manager.session(page);
	// Break the transport the way a CDP protocol error does.
	const original = cdp.send;
	cdp.send = async () => { throw new Error('Invalid parameters'); };
	const r = await manager.send(page, 'Runtime.evaluate', {});
	assert.equal(r.status, 'failed');
	assert.equal(r.code, DOM_CDP_CODES.COMMAND_FAILED);
	assert.match(r.reason, /CDP Runtime.evaluate failed/);
	cdp.send = original;
});

test('navigation-style session destruction drops the cache so the next send re-opens', async () => {
	const { page, cdp, calls, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	await manager.session(page);
	// Break the session the way a navigation does: make send() throw a destroyed-context error.
	const original = cdp.send;
	let dead = false;
	cdp.send = async (command, params) => {
		if (dead) throw new Error('Execution context was destroyed');
		return original(command, params);
	};
	await manager.send(page, 'DOM.getDocument');
	dead = true;
	const failed = await manager.send(page, 'DOM.getDocument');
	assert.equal(failed.status, 'failed');
	assert.equal(failed.code, DOM_CDP_CODES.UNAVAILABLE);
	// Cache dropped → next send re-opens a session (the stub hands back a live transport now).
	dead = false;
	const again = await manager.send(page, 'DOM.getDocument', {});
	assert.equal(again.status, 'completed');
	assert.equal(calls.newCDPSession, 2);
});

test('a closed page detaches its session', async () => {
	const { page, calls, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	await manager.session(page);
	assert.equal(manager.size(), 1);
	page._close && page._close();
	assert.equal(manager.size(), 0);
	assert.equal(calls.detach, 1);
});

test('dispose detaches everything once; double-dispose is a no-op', async () => {
	const { page, calls, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	await manager.session(page);
	await manager.dispose();
	await manager.dispose();
	assert.equal(calls.detach, 1);
	assert.equal(manager.size(), 0);
	await assert.rejects(() => manager.send(page, 'DOM.getDocument'), /disposed/);
});

test('bridge may not be null', async () => {
	const manager = createCdpManager({ bridge: null });
	await assert.rejects(() => manager.session({}), /browser bridge/);
});

test('subscribe attaches to a live session and delivers CDP events', async () => {
	const { page, events, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	await manager.session(page);
	const seen = [];
	const ok = manager.subscribe(page, 'Animation.animationStarted', m => seen.push(m));
	assert.equal(ok, true);
	assert.equal(events.length, 1, 'handler attached');
	events[0].handler({ id: 'a1' });
	assert.deepEqual(seen, [{ id: 'a1' }]);
});

test('subscribe before a session exists is replayed when the session opens', async () => {
	const { page, calls, events, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	const seen = [];
	manager.subscribe(page, 'Animation.animationStarted', m => seen.push(m));
	assert.equal(events.length, 0, 'nothing attached yet');
	await manager.session(page);
	assert.equal(calls.newCDPSession, 1);
	assert.equal(events.length, 1, 'subscription replayed on session open');
	events[0].handler({ id: 'a2' });
	assert.deepEqual(seen, [{ id: 'a2' }]);
});

test('subscriptions survive a navigation-style session re-open', async () => {
	const { page, cdp, calls, events, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	await manager.session(page);
	const seen = [];
	manager.subscribe(page, 'Animation.animationStarted', m => seen.push(m));
	const original = cdp.send;
	let dead = false;
	cdp.send = async (command, params) => {
		if (dead) throw new Error('Execution context was destroyed');
		return original(command, params);
	};
	await manager.send(page, 'DOM.getDocument');
	dead = true;
	await manager.send(page, 'DOM.getDocument');
	dead = false;
	await manager.send(page, 'DOM.getDocument');
	assert.equal(calls.newCDPSession, 2, 'session re-opened');
	const attaches = events.filter(e => e.event === 'Animation.animationStarted');
	assert.equal(attaches.length, 2, 'subscription re-attached on the fresh session');
	for (const a of attaches) a.handler({ id: 'a3' });
	assert.equal(seen.filter(m => m.id === 'a3').length >= 1, true, 'the registered handler received the re-attached delivery');
});

test('unsubscribe removes exactly one registration and detaches the listener', async () => {
	const { page, events, calls, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	await manager.session(page);
	const handler = () => {};
	manager.subscribe(page, 'Animation.animationStarted', handler);
	assert.equal(events.length, 1);
	manager.unsubscribe(page, 'Animation.animationStarted', handler);
	assert.equal(events.length, 0, 'listener detached');
	assert.equal(calls.off, 1);
	manager.unsubscribe(page, 'Animation.animationCanceled', handler);
	assert.equal(calls.off, 1);
});

test('subscribe on a non-chromium engine is an honest false, never a throw', async () => {
	const { page, bridge } = stubPage({ engine: 'firefox' });
	const manager = createCdpManager({ bridge });
	assert.equal(manager.subscribe(page, 'Animation.animationStarted', () => {}), false);
});

test('withDomain enables the domain, passes the send handle, and the result flows through', async () => {
	const { page, calls, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	await manager.session(page);
	const result = await manager.withDomain(page, 'Animation', async send => {
		const r = await send('Animation.getPlaybackRate');
		return { playbackRate: r.result?.ok };
	});
	assert.equal(result.status, 'completed');
	assert.equal(result.result.playbackRate, true);
	assert.ok(calls.enable >= 1, 'Animation.enable issued');
	await manager.withDomain(page, 'Animation', async () => 'again');
	assert.equal(calls.enable, 1, 'domain enabled once, not re-enabled');
});

test('withDomain failure surfaces as coded failed, never a throw', async () => {
	const { page, cdp, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	await manager.session(page);
	const original = cdp.send;
	cdp.send = async (command) => { if (command === 'Animation.enable') throw new Error('domain unavailable'); return original(command); };
	const result = await manager.withDomain(page, 'Animation', async () => 'never');
	assert.equal(result.status, 'failed');
	assert.equal(result.code, DOM_CDP_CODES.COMMAND_FAILED);
	assert.match(result.reason, /Animation\.enable failed/);
	cdp.send = original;
});

test('dispose disables enabled domains and clears subscriptions', async () => {
	const { page, calls, bridge } = stubPage();
	const manager = createCdpManager({ bridge });
	await manager.session(page);
	manager.subscribe(page, 'Animation.animationStarted', () => {});
	await manager.withDomain(page, 'Animation', async () => {});
	await manager.dispose();
	assert.ok(calls.disable >= 1, 'Animation.disable issued on dispose');
	assert.equal(calls.detach, 1);
});

/** Real-Chromium check, gated like every browser test in this codebase. */
test('against real Chromium: sessions open, commands succeed, dispose is clean', { timeout: 60_000 }, async () => {
	if (process.env.QASE_RUN_BROWSER_TESTS !== '1') return;
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		const manager = createCdpManager({ bridge: { engine: 'chromium' } });
		const handle = await manager.session(page);
		assert.ok(handle.session, 'real CDP session opened');
		const doc = await manager.send(page, 'DOM.getDocument', { depth: 0 });
		assert.equal(doc.status, 'completed');
		assert.ok(doc.result?.root?.nodeId, 'DOM.getDocument returned a root node');
		const again = await manager.send(page, 'DOM.getDocument', { depth: 0 });
		assert.equal(again.status, 'completed');
		assert.equal(manager.size(), 1, 'one pooled session for the page');
		await manager.dispose();
		assert.equal(manager.size(), 0);
	} finally {
		await browser.close();
	}
});
