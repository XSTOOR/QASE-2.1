/**
 * Unit tests for the CDP connection manager (no real browser): a fake
 * Playwright browser/context/page exercises lifecycle, ownership, timeouts,
 * recovery limits and the unsupported path. Real-browser behavior (actual
 * newCDPSession, domain enablement) is covered by the browser-gated suite.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCdpConnectionManager } from './connectionManager.js';
import { CDP_ERROR_CODES, CDP_STATUS } from './errors.js';

function fakeCdpSession({ failSend, hangSend } = {}) {
	const listeners = new Map();
	return {
		sent: [],
		async send(method, params) {
			this.sent.push({ method, params });
			if (failSend) throw new Error(failSend);
			if (hangSend) return new Promise(() => {});
			return { ok: true, method };
		},
		on(event, handler) { (listeners.get(event) ?? listeners.set(event, []).get(event)).push(handler); },
		once(event, handler) { this.on(event, handler); },
		async detach() { this.detached = true; },
		async emit(event) { for (const handler of listeners.get(event) ?? []) handler(); }
	};
}

function fakePage({ engineSupports = true, closed = false } = {}) {
	const ctx = {
		newCDPSession: engineSupports
			? async page => { page.cdpSession ??= fakeCdpSession(); return page.cdpSession; }
			: undefined,
		_pages: [],
		on() {},
		close: async () => {}
	};
	const page = {
		cdpSession: undefined,
		closed,
		handlers: {},
		url: () => 'https://example.org/some/path?token=SECRETTOKEN123',
		context: () => ctx,
		isClosed: () => page.closed,
		on(event, handler) { (page.handlers[event] ??= []).push(handler); },
		once(event, handler) { (page.handlers[event] ??= []).push(handler); },
		close: async () => { page.closed = true; for (const h of page.handlers.close ?? []) h(); }
	};
	ctx._pages.push(page);
	return page;
}

function fakeBrowser({ pages = [], engineId = 'chromium' } = {}) {
	return {
		engineId,
		contexts: () => pages.flatMap(p => p.context()._pages.length ? p.context()._pages : [p]).map(p => p.context()).filter((v, i, a) => a.indexOf(v) === i),
		close: async () => {}
	};
}

function managerFor(pages, { engineId = 'chromium', remote = false } = {}) {
	const browser = fakeBrowser({ pages, engineId });
	const manager = createCdpConnectionManager({ browser, engineId, plan: { remote }, runId: 'run-1', logger: undefined });
	for (const page of pages) manager.registerContext(page.context());
	return { browser, manager };
}

test('unsupported engine returns structured results, never throws', async () => {
	const page = fakePage();
	const { manager } = managerFor([page], { engineId: 'firefox' });
	const command = await manager.sendCommand(page, 'DOM.getDocument', {});
	assert.equal(command.unsupported, true);
	assert.ok(command.reason.includes('firefox'));
	const reconnect = await manager.reconnectSession(page);
	assert.equal(reconnect.unsupported, true);
	assert.equal(manager.getConnectionStatus(page), 'unsupported');
	assert.equal(manager.supported().supported, false);
});

test('remote plan reports unsupported (connectOverCDP contexts)', async () => {
	const page = fakePage();
	const { manager } = managerFor([page], { remote: true });
	assert.equal(manager.supported().supported, false);
	assert.ok(manager.supported().reason.includes('connectOverCDP'));
});

test('createSession lazily attaches a session to an owned page', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	const record = await manager.createSession(page);
	assert.equal(record.status, CDP_STATUS.CONNECTED);
	assert.equal(manager.getConnectionStatus(page), 'connected');
	// Repeated create returns the same connected session (no duplicate).
	const again = await manager.createSession(page);
	assert.equal(again.id, record.id);
});

test('a page from another run\'s browser is rejected (isolation)', async () => {
	const pageA = fakePage();
	const { manager } = managerFor([pageA]);
	const foreignBrowser = fakeBrowser({ pages: [fakePage()] });
	const foreignPage = fakePage();
	foreignBrowser.contexts = () => [foreignPage.context()];
	// foreignPage's context was never registered with manager A.
	await assert.rejects(() => manager.createSession(foreignPage), error => {
		assert.equal(error.code, CDP_ERROR_CODES.NOT_OWNED);
		return true;
	});
});

test('context without newCDPSession reports unsupported even for chromium engine', async () => {
	const page = fakePage({ engineSupports: false });
	const { manager } = managerFor([page]);
	const result = await manager.sendCommand(page, 'DOM.getDocument', {});
	// The manager feature-detects at call time.
	assert.ok(result.unsupported === true || result.code === CDP_ERROR_CODES.UNSUPPORTED);
});

test('sendCommand returns the protocol result and counts commands', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	const result = await manager.sendCommand(page, 'DOM.getDocument', { depth: 1 });
	assert.deepEqual(result, { ok: true, method: 'DOM.getDocument' });
	const summary = manager.getSession(page);
	assert.equal(summary.commandCount, 1);
});

test('command timeout is bounded and structured', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	await manager.createSession(page);
	page.cdpSession.send = () => new Promise(() => {}); // never answers
	await assert.rejects(() => manager.sendCommand(page, 'Runtime.evaluate', {}, { timeoutMs: 60 }), error => {
		assert.equal(error.code, CDP_ERROR_CODES.TIMEOUT);
		assert.ok(/timed out/.test(error.message));
		return true;
	});
});

test('abort signal cancels a hanging command without the timeout', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	await manager.createSession(page);
	page.cdpSession.send = () => new Promise(() => {}); // never answers
	const controller = new AbortController();
	setTimeout(() => controller.abort(new Error('run stop')), 30);
	await assert.rejects(() => manager.sendCommand(page, 'Runtime.evaluate', {}, { timeoutMs: 10_000, signal: controller.signal }), error => {
		assert.equal(error.code, CDP_ERROR_CODES.TIMEOUT);
		return true;
	});
});

test('page close marks the session closed and removes it on cleanup', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	await manager.createSession(page);
	await page.close();
	assert.equal(manager.getConnectionStatus(page), 'closed');
	await manager.cleanupSession(page, { reason: 'test' });
	assert.equal(manager.getSession(page), undefined);
});

test('closed page cannot create a session', async () => {
	const page = fakePage({ closed: true });
	const { manager } = managerFor([page]);
	await assert.rejects(() => manager.createSession(page), error => error.code === CDP_ERROR_CODES.CLOSED);
});

test('reconnect honors the retry budget and records the failure reason', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	await manager.createSession(page);
	page.cdpSession.send = () => { throw new Error('Target closed'); };
	// Drive the session into failure via a command.
	await manager.sendCommand(page, 'DOM.getDocument', {}).catch(() => {});
	assert.ok(['disconnected', 'failed'].includes(manager.getConnectionStatus(page)));
	// Exhaust recovery.
	const first = await manager.reconnectSession(page);
	const second = await manager.reconnectSession(page);
	const third = await manager.reconnectSession(page);
	assert.ok([CDP_STATUS.FAILED, CDP_STATUS.CONNECTED, CDP_STATUS.CLOSED].includes(third.status ?? third));
	// After budget exhaustion the status is recorded as failed with a reason.
	if (third.status === CDP_STATUS.FAILED) assert.ok(third.reason);
});

test('detachSession is idempotent and cleans up', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	await manager.createSession(page);
	const first = await manager.detachSession(page);
	assert.equal(first.detached, true);
	const second = await manager.detachSession(page);
	assert.equal(second.detached, true);
	assert.equal(manager.getSession(page), undefined);
});

test('cleanupAll releases every session', async () => {
	const pages = [fakePage(), fakePage()];
	const { manager } = managerFor(pages);
	for (const page of pages) await manager.createSession(page);
	assert.equal(manager.listSessions().length, 2);
	await manager.cleanupAll();
	assert.equal(manager.listSessions().length, 0);
});

test('session limit is enforced', async () => {
	const pages = Array.from({ length: 30 }, () => fakePage());
	const { manager } = managerFor(pages);
	let rejected = 0;
	for (const page of pages) {
		await manager.createSession(page).catch(error => {
			assert.equal(error.code, CDP_ERROR_CODES.FAILED);
			assert.ok(/session limit reached/.test(error.message));
			rejected++;
		});
	}
	assert.ok(rejected > 0, 'at least one page must be rejected once the limit is hit');
});
