/**
 * Lifecycle tests for the CDP manager (ticket #21553): multi-tab session
 * independence, popup/page auto-registration via the context, navigation
 * staleness bookkeeping, frame command scoping and session recreation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCdpConnectionManager } from './connectionManager.js';
import { CDP_ERROR_CODES, CDP_STATUS } from './errors.js';

function fakeCdpSession() {
	const listeners = new Map();
	return {
		sent: [],
		async send(method, params) {
			this.sent.push({ method, params });
			if (method === 'Page.getFrameTree') {
				return { frameTree: { frame: { id: 'main-1', url: 'https://example.org/page' }, childFrames: [{ frame: { id: 'frame-a', parentId: 'main-1', url: 'https://iframe.example.org/embed' } }] } };
			}
			return { ok: true, method };
		},
		on(event, handler) { (listeners.get(event) ?? listeners.set(event, []).get(event)).push(handler); },
		once(event, handler) { this.on(event, handler); },
		removeListener(event, handler) { const l = listeners.get(event) ?? []; const i = l.indexOf(handler); if (i >= 0) l.splice(i, 1); },
		async detach() { this.detached = true; }
	};
}

function fakePage({ url = 'https://example.org/page', ctx } = {}) {
	const context = ctx ?? createFakeContext();
	const page = {
		cdpSession: undefined,
		closed: false,
		handlers: {},
		url: () => url,
		context: () => context,
		isClosed: () => page.closed,
		on(event, handler) { (page.handlers[event] ??= []).push(handler); },
		once(event, handler) { (page.handlers[event] ??= []).push(handler); },
		emit(event, arg) { for (const h of page.handlers[event] ?? []) h(arg); },
		close: async () => { page.closed = true; for (const h of page.handlers.close ?? []) h(); }
	};
	context._pages.push(page);
	return page;
}

function createFakeContext() {
	const ctx = {
		newCDPSession: async page => { page.cdpSession = fakeCdpSession(); return page.cdpSession; },
		_pages: [],
		handlers: {},
		on(event, handler) { (ctx.handlers[event] ??= []).push(handler); },
		emit(event, arg) { for (const h of ctx.handlers[event] ?? []) h(arg); },
		close: async () => {}
	};
	return ctx;
}

function fakeBrowser({ pages }) {
	return {
		contexts: () => [...new Set(pages.map(p => p.context()))],
		close: async () => {}
	};
}

function managerFor(pages) {
	const browser = fakeBrowser({ pages });
	const manager = createCdpConnectionManager({ browser, engineId: 'chromium', runId: 'run-L', logger: undefined });
	for (const page of pages) manager.registerContext(page.context());
	return { browser, manager };
}

test('multi-tab: two pages get independent sessions with independent protocol streams', async () => {
	const tab1 = fakePage();
	const tab2 = fakePage();
	const { manager } = managerFor([tab1, tab2]);
	const s1 = await manager.createSession(tab1);
	const s2 = await manager.createSession(tab2);
	assert.notEqual(s1.id, s2.id);
	assert.equal(manager.getConnectionStatus(tab1), CDP_STATUS.CONNECTED);
	assert.equal(manager.getConnectionStatus(tab2), CDP_STATUS.CONNECTED);
	// Commands to tab1 do not reach tab2's session.
	await manager.sendCommand(tab1, 'DOM.getDocument', {});
	assert.equal(tab1.cdpSession.sent.length, 1);
	assert.equal(tab2.cdpSession.sent.length, 0);
	await manager.sendCommand(tab2, 'DOM.getDocument', {});
	assert.equal(tab2.cdpSession.sent.length, 1);
	// Closing one tab leaves the other fully connected.
	await tab1.close();
	assert.equal(manager.getConnectionStatus(tab1), CDP_STATUS.CLOSED);
	assert.equal(manager.getConnectionStatus(tab2), CDP_STATUS.CONNECTED);
	await manager.sendCommand(tab2, 'DOM.getDocument', {});
	assert.equal(tab2.cdpSession.sent.length, 2);
});

test('popups: pages opened by the app are auto-registered and can get a session', async () => {
	const main = fakePage();
	const { manager } = managerFor([main]);
	// Main tab gets a session first (the run's active page).
	await manager.createSession(main);
	// The app opens a popup through the same context — a real popup shares it.
	const popup = fakePage({ url: 'https://example.org/popup', ctx: main.context() });
	main.context().emit('page', popup);
	await manager.createSession(popup);
	assert.equal(manager.getConnectionStatus(popup), CDP_STATUS.CONNECTED);
	// Popup close cleans up its own session only.
	await popup.close();
	assert.equal(manager.getConnectionStatus(popup), CDP_STATUS.CLOSED);
	assert.equal(manager.getConnectionStatus(main), CDP_STATUS.CONNECTED);
});

test('navigation: noteNavigation marks DOM state stale and counts navigations', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	await manager.createSession(page);
	assert.equal(manager.isDomStale(page), false);
	const noted = manager.noteNavigation(page, { frameId: 'main-1', isMain: true, url: 'https://example.org/page2' });
	assert.equal(noted.noted, true);
	assert.equal(manager.isDomStale(page), true);
	const summary = manager.getSession(page);
	assert.ok(summary.navigations >= 1);
	// Clearing after rebuilding the DOM cache works.
	manager.clearDomStale(page);
	assert.equal(manager.isDomStale(page), false);
});

test('navigation: a note on a page without a session is a no-op', () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	const noted = manager.noteNavigation(page, {});
	assert.equal(noted.noted, false);
});

test('recreateSession detaches the old session and yields a fresh connected one', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	const first = await manager.createSession(page);
	const oldSession = page.cdpSession;
	const fresh = await manager.recreateSession(page, { reason: 'stale after navigation' });
	assert.equal(fresh.status, CDP_STATUS.CONNECTED);
	assert.equal(oldSession.detached, true);
	assert.notEqual(manager.getSession(page).id, first.id);
	assert.ok(page.cdpSession !== oldSession);
});

test('frameFor resolves the main frame and a child iframe from the real frame tree', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	await manager.createSession(page);
	const main = await manager.frameFor(page, null);
	assert.equal(main.found, true);
	assert.equal(main.frameId, 'main-1');
	const child = { url: () => 'https://iframe.example.org/embed' };
	const resolved = await manager.frameFor(page, child);
	assert.equal(resolved.found, true);
	assert.equal(resolved.frameId, 'frame-a');
	// An unknown (detached) frame resolves to found:false with a reason.
	const ghost = { url: () => 'https://gone.example.org/x' };
	const missing = await manager.frameFor(page, ghost);
	assert.equal(missing.found, false);
	assert.match(missing.reason, /frame tree/);
});

test('sendFrameCommand scopes the command to the resolved frameId', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	await manager.createSession(page);
	const child = { url: () => 'https://iframe.example.org/embed' };
	const result = await manager.sendFrameCommand(page, child, 'Runtime.evaluate', { expression: '1+1' });
	assert.deepEqual(result, { ok: true, method: 'Runtime.evaluate' });
	const sent = page.cdpSession.sent.find(m => m.method === 'Runtime.evaluate');
	assert.equal(sent.params.frameId, 'frame-a');
});

test('sendFrameCommand returns a structured frame result for a detached frame', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	await manager.createSession(page);
	const ghost = { url: () => 'https://gone.example.org/x' };
	const result = await manager.sendFrameCommand(page, ghost, 'Runtime.evaluate', {});
	assert.equal(result.frameUnavailable, true);
	assert.match(result.reason, /frame tree/);
});

test('sendFrameCommand maps protocol frame-not-found errors to frame-level results', async () => {
	const page = fakePage();
	const { manager } = managerFor([page]);
	await manager.createSession(page);
	page.cdpSession.send = async (method, params) => {
		if (method === 'Runtime.evaluate') throw new Error('Frame with id 123 not found');
		if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-1', url: 'https://example.org/page' } } };
		return { ok: true };
	};
	const child = { url: () => 'https://example.org/page' };
	const result = await manager.sendFrameCommand(page, child, 'Runtime.evaluate', {});
	assert.equal(result.frameUnavailable, true);
	assert.match(result.reason, /Frame with id 123 not found/);
});

test('cleanupSession on a page leaves other tabs untouched', async () => {
	const tab1 = fakePage();
	const tab2 = fakePage();
	const { manager } = managerFor([tab1, tab2]);
	await manager.createSession(tab1);
	await manager.createSession(tab2);
	await manager.cleanupSession(tab1, { reason: 'execution step done' });
	assert.equal(manager.getSession(tab1), undefined);
	assert.equal(manager.getConnectionStatus(tab2), CDP_STATUS.CONNECTED);
});
