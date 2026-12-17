/**
 * PHASE 04 (#24455) — Edge frame lifecycle monitoring tests.
 *
 * Unit tests use a FAKE page (playwright-style on/off emitter) to verify the
 * monitor contract; browser-gated tests drive REAL frame attach/navigate/
 * detach on the REAL installed Edge (a page that adds + removes iframes and
 * navigates a frame).
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 + QASE_EDGE_ENABLED=true.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RUN_BROWSER_TESTS = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
const EDGE_ENABLED = String(process.env.QASE_EDGE_ENABLED ?? '') === 'true';
const enabled = RUN_BROWSER_TESTS && EDGE_ENABLED;
const skipReason = 'real-browser suite: set QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true';

import { createEdgeFrameLifecycleMonitor, FRAME_LIFECYCLE_EVENT, FRAME_LIFECYCLE_STATUS, EDGE_FRAME_LIFECYCLE_VERSION } from './frameLifecycle.js';

/** Minimal playwright-style event emitter page. */
function fakePage() {
	const listeners = new Map();
	return {
		on(kind, handler) { listeners.set(kind, [...(listeners.get(kind) ?? []), handler]); },
		off(kind, handler) { const l = listeners.get(kind) ?? []; const i = l.indexOf(handler); if (i >= 0) l.splice(i, 1); },
		emit(kind, payload) { for (const handler of listeners.get(kind) ?? []) handler(payload); },
		listenerCount(kind) { return (listeners.get(kind) ?? []).length; },
	};
}

function fakeFrame({ id = 'frame-1', name = '', url = 'https://example.test/frame.html' } = {}) {
	return { id: () => id, name: () => name, url: () => url };
}

test('EDGE-FLC-001 attach registers a frame, event recorded with unique id', () => {
	const page = fakePage();
	const monitor = createEdgeFrameLifecycleMonitor({ page, sessionId: 'edge-flc-1' });
	page.emit(FRAME_LIFECYCLE_EVENT.ATTACHED, fakeFrame({ id: 'frame-1' }));
	const events = monitor.events();
	assert.equal(events.length, 1);
	assert.equal(events[0].kind, FRAME_LIFECYCLE_EVENT.ATTACHED);
	assert.ok(events[0].eventId.startsWith('fle-'));
	assert.match(events[0].frameKey, /^pw-frame-/);
	assert.equal(monitor.frameCount(), 1);
	const record = monitor.frames()[0];
	assert.equal(record.status, FRAME_LIFECYCLE_STATUS.ACTIVE);
	monitor.stop();
});

test('EDGE-FLC-002 navigate updates the record, detach retains history', () => {
	const page = fakePage();
	const monitor = createEdgeFrameLifecycleMonitor({ page, limits: { burstWindowMs: 0 } });
	// ONE frame object across its lifecycle (attach → navigate → detach), like
	// Playwright delivers the same frame instance for every event kind. The
	// frame's url CHANGES after navigation (mutable function, same object).
	let currentUrl = 'https://example.test/a.html';
	const frame = { name: () => '', url: () => currentUrl };
	page.emit(FRAME_LIFECYCLE_EVENT.ATTACHED, frame);
	currentUrl = 'https://example.test/b.html';
	page.emit(FRAME_LIFECYCLE_EVENT.NAVIGATED, frame);
	page.emit(FRAME_LIFECYCLE_EVENT.DETACHED, frame);
	const record = monitor.frames()[0];
	assert.equal(record.navigations, 1);
	assert.equal(record.url, 'https://example.test/b.html');
	assert.ok([FRAME_LIFECYCLE_STATUS.DETACHED, FRAME_LIFECYCLE_STATUS.TRANSIENT].includes(record.status));
	assert.ok(record.detachedAt > 0);
	// History is RETAINED after detach
	assert.equal(monitor.frameCount(), 1);
	assert.equal(monitor.events().length, 3);
	monitor.stop();
});

test('EDGE-FLC-003 rapid create/destroy within burst window → transient record, bounded volume', () => {
	const page = fakePage();
	const monitor = createEdgeFrameLifecycleMonitor({ page, limits: { burstWindowMs: 250 } });
	const frame = fakeFrame({ id: 'frame-t' });
	page.emit(FRAME_LIFECYCLE_EVENT.ATTACHED, frame);
	page.emit(FRAME_LIFECYCLE_EVENT.DETACHED, frame); // immediately
	const record = monitor.frames()[0];
	assert.equal(record.status, FRAME_LIFECYCLE_STATUS.TRANSIENT);
	assert.equal(record.transient, true);
	// 20 rapid create/destroy cycles → each pair shares ONE frame object (as
	// Playwright delivers), so 40 events + 20 frame records.
	for (let i = 0; i < 20; i++) {
		const burst = fakeFrame({ id: `frame-${i}` });
		page.emit(FRAME_LIFECYCLE_EVENT.ATTACHED, burst);
		page.emit(FRAME_LIFECYCLE_EVENT.DETACHED, burst);
	}
	assert.equal(monitor.events().length, 42);
	assert.equal(monitor.frameCount(), 21);
	monitor.stop();
});

test('EDGE-FLC-004 duplicate events within dedupe window recorded once', () => {
	const page = fakePage();
	const monitor = createEdgeFrameLifecycleMonitor({ page, limits: { burstWindowMs: 0, dedupeWindowMs: 5000 } });
	const frame = fakeFrame({ id: 'frame-d' });
	page.emit(FRAME_LIFECYCLE_EVENT.ATTACHED, frame);
	// duplicate navigate within window (same frame object, same url)
	page.emit(FRAME_LIFECYCLE_EVENT.NAVIGATED, frame);
	page.emit(FRAME_LIFECYCLE_EVENT.NAVIGATED, frame);
	assert.equal(monitor.events().filter(e => e.kind === FRAME_LIFECYCLE_EVENT.NAVIGATED).length, 1);
	// but a DIFFERENT frame (new object, new url) is a new event
	const other = fakeFrame({ id: 'frame-d2', url: 'https://example.test/other.html' });
	page.emit(FRAME_LIFECYCLE_EVENT.NAVIGATED, other);
	assert.equal(monitor.events().filter(e => e.kind === FRAME_LIFECYCLE_EVENT.NAVIGATED).length, 2);
	monitor.stop();
});

test('EDGE-FLC-005 stale-reference detection: markStale flags, isActive goes false', () => {
	const page = fakePage();
	const monitor = createEdgeFrameLifecycleMonitor({ page });
	const frame = fakeFrame({ id: 'frame-s' });
	page.emit(FRAME_LIFECYCLE_EVENT.ATTACHED, frame);
	const frameKey = monitor.frames()[0].frameKey;
	assert.equal(monitor.isActive(frameKey), true);
	assert.equal(monitor.markStale(frameKey), true);
	assert.equal(monitor.isActive(frameKey), false);
	const record = monitor.frames()[0];
	assert.equal(record.status, FRAME_LIFECYCLE_STATUS.STALE);
	assert.equal(monitor.status().stale, 1);
	monitor.stop();
});

test('EDGE-FLC-006 event history is bounded with an honest dropped counter', () => {
	const page = fakePage();
	const monitor = createEdgeFrameLifecycleMonitor({ page, limits: { maxEvents: 10, burstWindowMs: 0, dedupeWindowMs: 0 } });
	for (let i = 0; i < 25; i++) {
		page.emit(FRAME_LIFECYCLE_EVENT.ATTACHED, fakeFrame({ id: `frame-${i}` }));
	}
	assert.equal(monitor.events().length, 10);
	assert.equal(monitor.droppedEventCount(), 15);
	assert.equal(monitor.status().eventsTotal, 25);
	monitor.stop();
});

test('EDGE-FLC-007 stop removes every listener (safe twice)', () => {
	const page = fakePage();
	const monitor = createEdgeFrameLifecycleMonitor({ page });
	assert.equal(page.listenerCount(FRAME_LIFECYCLE_EVENT.ATTACHED), 1);
	assert.equal(page.listenerCount(FRAME_LIFECYCLE_EVENT.NAVIGATED), 1);
	assert.equal(page.listenerCount(FRAME_LIFECYCLE_EVENT.DETACHED), 1);
	monitor.stop();
	assert.equal(page.listenerCount(FRAME_LIFECYCLE_EVENT.ATTACHED), 0);
	assert.equal(page.listenerCount(FRAME_LIFECYCLE_EVENT.NAVIGATED), 0);
	assert.equal(page.listenerCount(FRAME_LIFECYCLE_EVENT.DETACHED), 0);
	monitor.stop(); // idempotent
	// events after stop are not recorded (listeners removed)
	page.emit(FRAME_LIFECYCLE_EVENT.ATTACHED, fakeFrame({ id: 'frame-x' }));
	assert.equal(monitor.events().length, 0);
});

test('EDGE-FLC-008 version + vocabulary constants', () => {
	assert.equal(EDGE_FRAME_LIFECYCLE_VERSION, '1.0.0');
	assert.equal(FRAME_LIFECYCLE_EVENT.ATTACHED, 'frameattached');
	assert.equal(FRAME_LIFECYCLE_STATUS.TRANSIENT, 'transient');
});

// ── REAL-EDGE browser-gated suite ───────────────────────────────────

test('EDGE-FLC-B01 real Edge: dynamic iframe add/navigate/remove drives lifecycle events', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await context.route('https://flc.test/page.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="host"></div></body></html>' }));
		await context.route('https://flc.test/one.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><p id="one">one</p></body></html>' }));
		await context.route('https://flc.test/two.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><p id="two">two</p></body></html>' }));
		await page.goto('https://flc.test/page.html', { waitUntil: 'load' });

		const monitor = createEdgeFrameLifecycleMonitor({ page, sessionId: 'edge-flc-b01' });
		try {
			// dynamic frame creation
			await page.evaluate(() => {
				const frame = document.createElement('iframe');
				frame.id = 'dyn';
				frame.src = 'https://flc.test/one.html';
				document.body.appendChild(frame);
			});
			await page.waitForTimeout(400);
			// frame navigation (src change → framenavigated)
			await page.evaluate(() => { document.getElementById('dyn').src = 'https://flc.test/two.html'; });
			await page.waitForTimeout(400);
			// frame removal (→ framedetached)
			await page.evaluate(() => { document.getElementById('dyn').remove(); });
			await page.waitForTimeout(400);

			const kinds = monitor.events().map(e => e.kind);
			assert.ok(kinds.includes(FRAME_LIFECYCLE_EVENT.ATTACHED), `events: ${kinds.join(',')}`);
			assert.ok(kinds.includes(FRAME_LIFECYCLE_EVENT.NAVIGATED), `events: ${kinds.join(',')}`);
			assert.ok(kinds.includes(FRAME_LIFECYCLE_EVENT.DETACHED), `events: ${kinds.join(',')}`);
			const record = monitor.frames()[0];
			assert.ok(record, 'frame record retained');
			assert.ok(record.navigations >= 1, `navigations: ${record.navigations}`);
			// after removal the record is detached (or transient) but RETAINED
			assert.ok([FRAME_LIFECYCLE_STATUS.DETACHED, FRAME_LIFECYCLE_STATUS.TRANSIENT].includes(record.status), `status: ${record.status}`);
		} finally {
			monitor.stop();
		}
		await context.close();
	} finally {
		await browser.close();
	}
});

test('EDGE-FLC-B02 real Edge: rapid create/destroy bursts stay bounded and honest', { skip: enabled ? false : skipReason }, async () => {
	const { chromium } = await import('playwright');
	const { localBrowserEntry } = await import('../localBrowserRegistry.js');
	const registry = await localBrowserEntry('edge');
	const browser = await chromium.launch({ executablePath: registry.executablePath, headless: true, timeout: 30000 });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await context.route('https://flc.test/page.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="host"></div></body></html>' }));
		await page.goto('https://flc.test/page.html', { waitUntil: 'load' });
		const monitor = createEdgeFrameLifecycleMonitor({ page });
		try {
			for (let i = 0; i < 15; i++) {
				await page.evaluate(() => {
					const frame = document.createElement('iframe');
					frame.src = 'about:blank';
					document.body.appendChild(frame);
					frame.remove();
				});
			}
			await page.waitForTimeout(500);
			const status = monitor.status();
			assert.ok(status.eventsTotal >= 10, `eventsTotal: ${status.eventsTotal}`);
			// every event in history has a unique id and kind
			const ids = monitor.events().map(e => e.eventId);
			assert.equal(new Set(ids).size, ids.length, 'event ids unique');
		} finally {
			monitor.stop();
		}
		await context.close();
	} finally {
		await browser.close();
	}
});
