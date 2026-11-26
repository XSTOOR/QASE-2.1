/**
 * Unit tests for the DOM Engine CDP connection manager (Phase 3.1).
 * Stubbed Playwright page/context — no browser is ever launched here, which
 * is itself an acceptance criterion (asserted via stub call counts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCdpManager, DOM_CDP_CODES } from './cdp.js';

function stubPage({ engine = 'chromium', failOpen = false, commands = {} } = {}) {
	const calls = { newCDPSession: 0, detach: 0, close: 0 };
	const cdp = {
		send: async (command, params) => {
			if (commands[command]) return commands[command](params);
			return { ok: true, command };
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
	return { page, cdp, calls, bridge: { engine } };
}

test('acquires and caches one session per page; second send reuses it', async () => {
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
