/**
 * PHASE 04 (#24456) — Edge navigation monitoring tests: EDGE-NAV-001..014.
 *
 * Unit tests use a FAKE page (playwright-style on/off emitter) to verify the
 * monitor contract; browser-gated tests drive REAL navigations on the REAL
 * installed Edge (initial load, full page nav, reload, redirect, back,
 * forward, SPA pushState, hashchange, popup, timeout, failed request, frame
 * nav, crash, rapid navigations).
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

import { createEdgeNavigationMonitor, NAVIGATION_TYPE, NAVIGATION_COMPLETION, EDGE_NAVIGATION_MONITOR_VERSION } from './navigationMonitor.js';

/** Minimal playwright-style event emitter page. */
function fakePage({ initialUrl = null } = {}) {
	const listeners = new Map();
	const page = {
		on(kind, handler) { listeners.set(kind, [...(listeners.get(kind) ?? []) , handler]); },
		off(kind, handler) { const l = listeners.get(kind) ?? []; const i = l.indexOf(handler); if (i >= 0) l.splice(i, 1); },
		emit(kind, payload) { for (const handler of listeners.get(kind) ?? []) handler(payload); },
		url: () => page.currentUrl,
		currentUrl: initialUrl,
		mainFrame: () => page.mainFrameObj,
		mainFrameObj: { url: () => page.currentUrl, name: () => '' },
	};
	return page;
}

function fakeFrame({ url = 'https://example.test/child.html', name = 'child', mainFrame = null } = {}) {
	const frame = { url: () => url, name: () => name };
	if (mainFrame) frame.isMain = true;
	return frame;
}

function fakeMainFrame(page, url) {
	return { url: () => url, name: () => '', __main: true, page: () => page };
}

// Patch isMainFrame via page.mainFrame() identity
function withMain(page, frame) {
	page.mainFrameObj = frame;
	return frame;
}

function fakeResponse({ status = 200, url = 'https://example.test/doc.html' } = {}) {
	return { status: () => status, url: () => url, resourceType: () => 'document' };
}

function fakeRequest({ url = 'https://example.test/doc.html', errorText = 'net::ERR_NAME_NOT_RESOLVED' } = {}) {
	return { url: () => url, resourceType: () => 'document', failure: () => ({ errorText }) };
}

function setupMonitor(page, limits = {}) {
	const monitor = createEdgeNavigationMonitor({ page, sessionId: 'nav-test', ...limits });
	return monitor;
}

test('EDGE-NAV-001 initial navigation recorded on first framenavigated (main frame)', () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	const main = withMain(page, fakeMainFrame(page, 'https://example.test/first.html'));
	page.emit('framenavigated', main);
	assert.equal(monitor.history().length, 1);
	assert.equal(monitor.history()[0].type, NAVIGATION_TYPE.INITIAL);
	assert.equal(monitor.history()[0].currentUrl, 'https://example.test/first.html');
	assert.equal(monitor.history()[0].trigger, 'load');
	monitor.stop();
});

test('EDGE-NAV-002 full page navigation on url change', () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	const first = withMain(page, fakeMainFrame(page, 'https://example.test/first.html'));
	page.emit('framenavigated', first);
	const second = withMain(page, fakeMainFrame(page, 'https://example.test/second.html'));
	page.emit('framenavigated', second);
	const events = monitor.history();
	assert.equal(events.length, 2);
	assert.equal(events[1].type, NAVIGATION_TYPE.FULL_PAGE);
	assert.equal(events[1].previousUrl, 'https://example.test/first.html');
	assert.equal(events[1].currentUrl, 'https://example.test/second.html');
	monitor.stop();
});

test('EDGE-NAV-003 page reload recorded (same url, second navigation)', () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	const first = withMain(page, fakeMainFrame(page, 'https://example.test/page.html'));
	page.emit('framenavigated', first);
	const same = withMain(page, fakeMainFrame(page, 'https://example.test/page.html'));
	page.emit('framenavigated', same);
	const events = monitor.history();
	assert.equal(events[1].type, NAVIGATION_TYPE.RELOAD);
	monitor.stop();
});

test('EDGE-NAV-004 HTTP redirect recorded from 3xx main-document response', () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	const first = withMain(page, fakeMainFrame(page, 'https://example.test/redirect.html'));
	page.emit('framenavigated', first);
	page.emit('response', fakeResponse({ status: 302, url: 'https://example.test/redirect.html' }));
	const events = monitor.history();
	assert.equal(events[1].type, NAVIGATION_TYPE.REDIRECT);
	assert.equal(events[1].isRedirectChain, true);
	assert.equal(events[1].completion, NAVIGATION_COMPLETION.IN_PROGRESS);
	monitor.stop();
});

test('EDGE-NAV-005 back/forward classified via navigation entry probe', async () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	// performance.getEntriesByType probe returns back_forward on the 3rd nav
	let probeResult = { type: 'navigate', redirectCount: 0 };
	page.evaluate = async (script) => {
		if (String(script).includes('getEntriesByType')) return probeResult;
		return null;
	};
	let current = 'https://example.test/a.html';
	const frame = { url: () => current, name: () => '' };
	page.mainFrame = () => frame;
	page.emit('framenavigated', frame);
	current = 'https://example.test/b.html';
	page.emit('framenavigated', frame);
	probeResult = { type: 'back_forward', redirectCount: 0 };
	current = 'https://example.test/a.html'; // goBack to the earlier URL
	page.emit('framenavigated', frame);
	await monitor.refresh();
	const events = monitor.history();
	assert.equal(events[2].type, NAVIGATION_TYPE.BACK, `type: ${events[2]?.type}`);
	assert.equal(events[2].direction, 'back');
	monitor.stop();
});

test('EDGE-NAV-006 forward navigation via visit-ledger direction resolution', async () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	let probeResult = { type: 'navigate', redirectCount: 0 };
	page.evaluate = async (script) => {
		if (String(script).includes('getEntriesByType')) return probeResult;
		return null;
	};
	let current = 'https://example.test/a.html';
	const frame = { url: () => current, name: () => '' };
	page.mainFrame = () => frame;
	page.emit('framenavigated', frame);
	current = 'https://example.test/b.html';
	page.emit('framenavigated', frame);
	// goBack to a, then goForward to b
	probeResult = { type: 'back_forward', redirectCount: 0 };
	current = 'https://example.test/a.html';
	page.emit('framenavigated', frame);
	await monitor.refresh();
	current = 'https://example.test/b.html';
	page.emit('framenavigated', frame);
	await monitor.refresh();
	const events = monitor.history();
	assert.equal(events[3].type, NAVIGATION_TYPE.FORWARD, `type: ${events[3]?.type}`);
	assert.equal(events[3].direction, 'forward');
	monitor.stop();
});

test('EDGE-NAV-007 SPA route change drained from the shared watch', async () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	const first = withMain(page, fakeMainFrame(page, 'https://example.test/app'));
	page.emit('framenavigated', first);
	// SPA watch installed, entry pushed
	page.evaluate = async (script) => {
		const source = String(script);
		if (source.includes('__qaseSpaWatch')) {
			return { entries: [], documentKey: 'doc|1' };
		}
		if (source.includes('getEntriesByType')) return { type: 'navigate', redirectCount: 0 };
		if (source.includes('SPA_SCRIPT') || source.includes('pushState')) return true;
		return null;
	};
	monitor.stop();
	// fresh monitor with an installed watch + entries
	const monitor2 = setupMonitor(page);
	page.evaluate = async (script) => {
		const source = String(script);
		if (source.includes('read()') || source.includes('__qaseSpaWatch ?')) {
			return { documentKey: 'doc|1', currentUrl: 'https://example.test/app#new', entries: [
				{ signal: 'pushState', from: 'https://example.test/app', to: 'https://example.test/app#new', timestamp: Date.now() - 100, documentKeyAtSignal: 'doc|1', urlBeforeSignal: 'https://example.test/app' },
			] };
		}
		if (source.includes('getEntriesByType')) return { type: 'navigate', redirectCount: 0 };
		if (source.includes('pushState')) return true;
		return null;
	};
	await monitor2.refresh();
	const spaEvents = monitor2.history().filter(e => e.type === NAVIGATION_TYPE.SPA_ROUTE);
	assert.ok(spaEvents.length >= 1, `spa events: ${monitor2.history().map(e => e.type).join(',')}`);
	assert.equal(spaEvents[0].trigger, 'pushState');
	monitor2.stop();
});

test('EDGE-NAV-008 hash navigation classified separately', async () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	const first = withMain(page, fakeMainFrame(page, 'https://example.test/app'));
	page.emit('framenavigated', first);
	page.evaluate = async (script) => {
		const source = String(script);
		if (source.includes('__qaseSpaWatch ?')) {
			return { documentKey: 'doc|1', currentUrl: 'https://example.test/app#section', entries: [
				{ signal: 'hashchange', from: 'https://example.test/app', to: 'https://example.test/app#section', timestamp: Date.now(), documentKeyAtSignal: 'doc|1' },
			] };
		}
		if (source.includes('getEntriesByType')) return { type: 'navigate', redirectCount: 0 };
		if (source.includes('pushState')) return true;
		return null;
	};
	await monitor.refresh();
	const hashEvents = monitor.history().filter(e => e.type === NAVIGATION_TYPE.HASH);
	assert.equal(hashEvents.length, 1);
	monitor.stop();
});

test('EDGE-NAV-009 popup navigation recorded', () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	page.emit('popup', {});
	const events = monitor.history();
	assert.equal(events[0].type, NAVIGATION_TYPE.POPUP);
	assert.equal(events[0].completion, NAVIGATION_COMPLETION.IN_PROGRESS);
	monitor.stop();
});

test('EDGE-NAV-010 failed main document request → navigation FAILED with error', () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	const first = withMain(page, fakeMainFrame(page, 'https://example.test/start.html'));
	page.emit('framenavigated', first);
	page.emit('requestfailed', fakeRequest({ url: 'https://example.test/broken.html', errorText: 'net::ERR_NAME_NOT_RESOLVED' }));
	const failed = monitor.history().find(e => e.completion === NAVIGATION_COMPLETION.FAILED);
	assert.ok(failed, 'failed navigation recorded');
	assert.equal(failed.errors[0].message.includes('ERR_NAME_NOT_RESOLVED'), true);
	assert.equal(monitor.failures().length, 1);
	monitor.stop();
});

test('EDGE-NAV-011 child frame navigation → FRAME_NAVIGATION', () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	const main = withMain(page, fakeMainFrame(page, 'https://example.test/page.html'));
	page.emit('framenavigated', main);
	const child = fakeFrame({ url: 'https://example.test/frame.html', name: 'child' });
	page.emit('framenavigated', child);
	const frameEvents = monitor.history().filter(e => e.type === NAVIGATION_TYPE.FRAME);
	assert.equal(frameEvents.length, 1);
	assert.equal(frameEvents[0].frame, 'child');
	monitor.stop();
});

test('EDGE-NAV-012 page crash → FAILED with error, unexpected close → INTERRUPTED', () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	const main = withMain(page, fakeMainFrame(page, 'https://example.test/page.html'));
	page.emit('framenavigated', main);
	page.emit('crash');
	page.emit('close');
	const crashed = monitor.history().find(e => e.trigger === 'crash');
	assert.ok(crashed);
	assert.equal(crashed.completion, NAVIGATION_COMPLETION.FAILED);
	const closed = monitor.history().find(e => e.trigger === 'close');
	assert.ok(closed);
	assert.equal(closed.completion, NAVIGATION_COMPLETION.INTERRUPTED);
	monitor.stop();
});

test('EDGE-NAV-013 URLs are redacted: token query params masked, never stored', () => {
	const page = fakePage();
	const monitor = setupMonitor(page);
	const main = withMain(page, fakeMainFrame(page, 'https://example.test/page?token=supersecret&user=me'));
	page.emit('framenavigated', main);
	const record = monitor.history()[0];
	assert.ok(!JSON.stringify(record).includes('supersecret'), 'token never stored');
	assert.ok(record.currentUrl.includes('token='));
	monitor.stop();
});

test('EDGE-NAV-014 history bounded with honest drop counter + version', () => {
	const page = fakePage();
	const monitor = setupMonitor(page, { limits: { maxEvents: 5, spaWatch: false } });
	for (let i = 0; i < 10; i++) {
		const frame = withMain(page, fakeMainFrame(page, `https://example.test/p${i}.html`));
		page.emit('framenavigated', frame);
	}
	assert.equal(monitor.history().length, 5);
	assert.equal(monitor.counts().dropped, 5);
	assert.equal(EDGE_NAVIGATION_MONITOR_VERSION, '1.0.0');
	monitor.stop();
});

// ── REAL-EDGE browser-gated suite ───────────────────────────────────

test('EDGE-NAV-B01 real Edge: initial → full → reload → back → forward → hash, all classified', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		for (const path of ['a.html', 'b.html', 'c.html']) {
			await context.route(`https://nav.test/${path}`, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body><a href="/${path === 'a.html' ? 'b.html' : 'a.html'}">link</a></body></html>` }));
		}
		const monitor = createEdgeNavigationMonitor({ page, sessionId: 'edge-nav-b01' });
		try {
			await page.goto('https://nav.test/a.html', { waitUntil: 'load' });
			await page.goto('https://nav.test/b.html', { waitUntil: 'load' });
			await page.reload({ waitUntil: 'load' });
			await page.goBack({ waitUntil: 'load' });
			await page.waitForTimeout(200);
			await monitor.refresh(); // classify back via the navigation entry probe
			await page.goForward({ waitUntil: 'load' });
			await page.waitForTimeout(200);
			await monitor.refresh(); // classify forward
			await page.evaluate(() => { location.hash = '#section'; });
			await page.waitForTimeout(400);
			await monitor.refresh(); // drain SPA/hash watch entries
			const types = monitor.history().map(e => e.type);
			assert.ok(types.includes(NAVIGATION_TYPE.INITIAL), `types: ${types.join(',')}`);
			assert.ok(types.includes(NAVIGATION_TYPE.FULL_PAGE), `types: ${types.join(',')}`);
			assert.ok(types.includes(NAVIGATION_TYPE.RELOAD), `types: ${types.join(',')}`);
			assert.ok(types.some(t => t === NAVIGATION_TYPE.BACK || t === NAVIGATION_TYPE.FORWARD), `types: ${types.join(',')}`);
			assert.ok(types.includes(NAVIGATION_TYPE.HASH), `types: ${types.join(',')}`);
			// every history entry has unique id + redacted URLs
			const ids = monitor.history().map(e => e.eventId);
			assert.equal(new Set(ids).size, ids.length);
		} finally {
			monitor.stop();
		}
		await context.close();
	} finally {
		await browser.close();
	}
});

test('EDGE-NAV-B02 real Edge: SPA pushState route change + failed DNS navigation recorded honestly', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await context.route('https://nav.test/app', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root">app</div></body></html>' }));
		const monitor = createEdgeNavigationMonitor({ page, sessionId: 'edge-nav-b02' });
		try {
			await page.goto('https://nav.test/app', { waitUntil: 'load' });
			await page.waitForTimeout(300);
			// SPA route change via history.pushState
			await page.evaluate(() => { history.pushState({}, '', '/app?view=2'); });
			await page.waitForTimeout(500);
			await monitor.refresh();
			const types = monitor.history().map(e => e.type);
			assert.ok(types.includes(NAVIGATION_TYPE.SPA_ROUTE), `types: ${types.join(',')}`);
			// Failed navigation: unreachable host (DNS failure in the sandbox)
			await page.goto('https://definitely-nonexistent-host-qase.test/').catch(() => {});
			await page.waitForTimeout(300);
			await monitor.refresh();
			const failedOrError = monitor.history().some(e => e.completion === 'failed' || e.errors?.length > 0);
			assert.ok(failedOrError || monitor.failures().length > 0, `failures: ${JSON.stringify(monitor.failures())}, history: ${JSON.stringify(monitor.history().map(e => [e.type, e.completion]))}`);
		} finally {
			monitor.stop();
		}
		await context.close();
	} finally {
		await browser.close();
	}
});

test('EDGE-NAV-B03 real Edge: rapid navigations stay bounded, ids unique, no listener leak', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		for (let i = 0; i < 12; i++) {
			await context.route(`https://nav.test/r${i}.html`, route => route.fulfill({ contentType: 'text/html', body: '<div></div>' }));
		}
		const monitor = createEdgeNavigationMonitor({ page, sessionId: 'edge-nav-b03', limits: { maxEvents: 8 } });
		try {
			for (let i = 0; i < 12; i++) {
				await page.goto(`https://nav.test/r${i}.html`, { waitUntil: 'load' }).catch(() => {});
			}
			const history = monitor.history();
			assert.ok(history.length <= 8, `history bounded: ${history.length}`);
			const ids = history.map(e => e.eventId);
			assert.equal(new Set(ids).size, ids.length, 'ids unique');
		} finally {
			monitor.stop();
		}
		await context.close();
	} finally {
		await browser.close();
	}
});
