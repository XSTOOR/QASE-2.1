/**
 * DOM Engine façade tests (ticket #21555): the stable consumer surface on top
 * of the per-run CDP manager — capability reporting, snapshot/outline/styles,
 * degradation on non-Chromium without failing, navigation marking and release.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomEngine } from './domEngine.js';
import { createCdpConnectionManager } from './connectionManager.js';
import { CDP_STATUS } from './errors.js';

function fakeCdpSession() {
	const listeners = new Map();
	return {
		sent: [],
		async send(method, params) {
			this.sent.push({ method, params });
			if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-1', url: 'https://example.org/page' }, childFrames: [{ frame: { id: 'frame-a', parentId: 'main-1', url: 'https://iframe.example.org/embed' } }] } };
			if (method === 'DOMSnapshot.captureSnapshot') return { documents: [{ doc: 1 }] };
			if (method === 'DOM.getDocument') return { root: { nodeId: 1, childNodeCount: 7 } };
			if (method === 'CSS.getComputedStyleForNode') return { computedStyle: [{ name: 'display', value: 'block' }] };
			if (method === 'Runtime.evaluate') return { result: {} };
			return { ok: true };
		},
		on(event, handler) { (listeners.get(event) ?? listeners.set(event, []).get(event)).push(handler); },
		once(event, handler) { this.on(event, handler); },
		removeListener() {}, async detach() { this.detached = true; }
	};
}

function fakeBrowser({ engine = 'chromium' } = {}) {
	const ctx = {
		newCDPSession: async page => { page.cdpSession ??= fakeCdpSession(); return page.cdpSession; },
		handlers: {}, on(event, handler) { (ctx.handlers[event] ??= []).push(handler); }, close: async () => {}
	};
	const browser = {
		engine,
		contexts: () => [ctx],
		close: async () => {}
	};
	browser.cdp = createCdpConnectionManager({ browser, engineId: engine, runId: 'run-facade', logger: undefined });
	browser.cdp.registerContext(ctx);
	return { browser, ctx };
}

function fakePageIn(ctx) {
	return {
		cdpSession: undefined, closed: false, handlers: {},
		url: () => 'https://example.org/page',
		context: () => ctx, isClosed: () => false,
		on(event, handler) { (this.handlers[event] ??= []).push(handler); },
		once(event, handler) { (this.handlers[event] ??= []).push(handler); },
		close: async () => {}
	};
}

test('capabilities reports CDP support with the domain list', () => {
	const { browser } = fakeBrowser();
	const dom = createDomEngine(browser);
	const caps = dom.capabilities();
	assert.equal(caps.cdp, true);
	assert.equal(caps.engine, 'chromium');
	assert.ok(caps.domains.includes('DOMSnapshot'));
	assert.ok(caps.inspections.includes('snapshot'));
});

test('snapshot returns the protocol result with session identity', async () => {
	const { browser, ctx } = fakeBrowser();
	const dom = createDomEngine(browser);
	const page = fakePageIn(ctx);
	const snap = await dom.snapshot(page);
	assert.equal(snap.ok, true);
	assert.ok(snap.sessionId);
	assert.deepEqual(snap.dom.documents, [{ doc: 1 }]);
});

test('outline reads the document root and reports staleness', async () => {
	const { browser, ctx } = fakeBrowser();
	const dom = createDomEngine(browser);
	const page = fakePageIn(ctx);
	const outline = await dom.outline(page);
	assert.equal(outline.ok, true);
	assert.equal(outline.nodeId, 1);
	assert.equal(outline.children, 7);
	assert.equal(outline.stale, false);
	dom.navigated(page, { isMain: true });
	const after = await dom.outline(page);
	assert.equal(after.stale, true);
});

test('styles fetches computed style for a node', async () => {
	const { browser, ctx } = fakeBrowser();
	const dom = createDomEngine(browser);
	const page = fakePageIn(ctx);
	const styles = await dom.styles(page, 42);
	assert.equal(styles.ok, true);
	assert.equal(styles.computedStyle[0].name, 'display');
	assert.ok(page.cdpSession.sent.some(s => s.method === 'CSS.getComputedStyleForNode' && s.params.nodeId === 42));
});

test('non-Chromium: façade degrades to structured unsupported results, never throws', async () => {
	const { browser, ctx } = fakeBrowser({ engine: 'firefox' });
	const dom = createDomEngine(browser);
	const page = fakePageIn(ctx);
	assert.equal(dom.capabilities().cdp, false);
	assert.ok(dom.capabilities().reason.includes('firefox'));
	const snap = await dom.snapshot(page);
	assert.equal(snap.unsupported, true);
	const outline = await dom.outline(page);
	assert.equal(outline.unsupported, true);
	const styles = await dom.styles(page, 1);
	assert.equal(styles.unsupported, true);
	const status = dom.status(page);
	assert.equal(status, 'unsupported');
});

test('release ends the page session and leaves the engine reusable', async () => {
	const { browser, ctx } = fakeBrowser();
	const dom = createDomEngine(browser);
	const page = fakePageIn(ctx);
	await dom.outline(page);
	assert.equal(dom.status(page), CDP_STATUS.CONNECTED);
	await dom.release(page);
	assert.equal(dom.status(page), CDP_STATUS.INITIALIZING);
	// A new step can create a fresh session through the same façade.
	const again = await dom.outline(page);
	assert.equal(again.ok, true);
});

test('frameCommand delegates to the manager with frame scoping', async () => {
	const { browser, ctx } = fakeBrowser();
	const dom = createDomEngine(browser);
	const page = fakePageIn(ctx);
	await dom.outline(page);
	const child = { url: () => 'https://iframe.example.org/embed' };
	const result = await dom.frameCommand(page, child, 'Runtime.evaluate', { expression: '1' });
	// Scoped to the iframe's frameId (fake resolves it) and never an app-defect error.
	assert.ok(page.cdpSession.sent.some(s => s.method === 'Runtime.evaluate' && s.params.frameId === 'frame-a'));
	assert.ok(result.error === undefined && result.frameUnavailable === undefined);
});

test('createDomEngine rejects a browser without the CDP manager', () => {
	assert.throws(() => createDomEngine({ engine: 'chromium' }), TypeError);
});
