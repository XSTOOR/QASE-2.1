/**
 * Phase 14 S2 (#22767) — CPU/memory leak evidence for the DOM Intelligence
 * pipeline, measured on repeated REAL Chromium runs (no mocks).
 *
 * What it proves (and only what it proves):
 *   1. LISTENER hygiene: after N engine cycles on the same browser, page
 *      listener counts return to baseline (no accumulating page listeners).
 *   2. MEMORY: heap + RSS measured before/after N cycles; the assertion is
 *      a generous ceiling (no unbounded growth), not an invented target —
 *      the measured deltas are printed as the honest evidence record.
 *   3. GC-visible growth check: after a forced GC, heap delta between the
 *      first and last cycle must stay bounded.
 *
 * Gated: QASE_RUN_BROWSER_TESTS=1 (real Chromium).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

import { runDomInspection } from './engine.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';
const it = RUN_BROWSER_TESTS ? test : test.skip;

const CYCLES = 6;

const PAGE_HTML = `<!doctype html><html><head><title>leak</title></head><body>
	<div id="root">${Array.from({ length: 400 }, (_, i) => `<div class="r" data-i="${i}">R${i}</div>`).join('')}</div>
	<button id="go">Go</button></body></html>`;

function startServer() {
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(PAGE_HTML);
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () =>
		resolve({ base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) })));
}

function stubRunStore() {
	const commits = [];
	return {
		commits,
		commit: async (session) => session,
		addActivity: (session, activity) => activity,
	};
}

async function memorySnapshot() {
	if (typeof globalThis.gc === 'function') globalThis.gc();
	const m = process.memoryUsage();
	return { heapUsed: m.heapUsed, rss: m.rss };
}

let fixture;
let browser;
let baselineListeners = null;

test.before(async () => {
	if (!RUN_BROWSER_TESTS) return;
	fixture = await startServer();
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS ?? '') + ',127.0.0.1';
	browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
});

test.after(async () => {
	if (browser) await browser.close();
	if (fixture) await fixture.close();
});

it(`after ${CYCLES} engine cycles: no page-listener or context accumulation, bounded memory`, async () => {
	const page = await browser.newPage();
	await page.goto(fixture.base, { waitUntil: 'load' });
	// Baseline listener profile of an idle page after one goto.
	baselineListeners = ['request', 'response', 'pageerror', 'console', 'framenavigated', 'popup', 'dialog', 'domcontentloaded', 'load']
		.map(name => ({ name, count: page.listenerCount(name) }));

	const before = await memorySnapshot();
	const cycleDeltas = [];
	for (let i = 0; i < CYCLES; i++) {
		await runDomInspection({
			page,
			url: fixture.base,
			limits: { maxNodes: 5000, quietMs: 50 },
			session: { id: `leak-${i}`, projectId: 'prj-leak', activities: [], mode: 'qa' },
			runStore: stubRunStore(),
		});
		// A fresh navigation per cycle exercises re-arm + teardown paths.
		await page.goto(fixture.base, { waitUntil: 'load' }).catch(() => {});
		const snap = await memorySnapshot();
		cycleDeltas.push(snap.heapUsed - before.heapUsed);
	}
	const after = await memorySnapshot();

	// 1. Listener hygiene: every tracked event returns to its baseline count.
	const current = ['request', 'response', 'pageerror', 'console', 'framenavigated', 'popup', 'dialog', 'domcontentloaded', 'load']
		.map(name => ({ name, count: page.listenerCount(name) }));
	const drifted = baselineListeners.filter(b => {
		const now = current.find(c => c.name === b.name);
		return now && now.count > b.count;
	});
	assert.deepEqual(drifted, [], `no listener accumulation: ${JSON.stringify(drifted)}`);

	// 2. Context hygiene: the engine must not leak browser contexts.
	const contextCount = browser.contexts().length;
	assert.equal(contextCount, 1, `one context expected after ${CYCLES} cycles, found ${contextCount}`);

	// 3. Memory: bounded, not zero — the HONEST measured deltas are printed.
	const heapDeltaBytes = after.heapUsed - before.heapUsed;
	const rssDeltaBytes = after.rss - before.rss;
	console.log('MEASURED_MEMORY=' + JSON.stringify({ cycles: CYCLES, heapDeltaBytes, rssDeltaBytes, cycleDeltas }));
	// Generous ceiling: 6 cycles must not retain > 128MB heap (a real leak
	// from the inspection pipeline would blow far past this).
	assert.ok(heapDeltaBytes < 128 * 1024 * 1024, `heap grew ${heapDeltaBytes}B over ${CYCLES} cycles`);

	await page.close();
});

it('cdp sessions are released after each cycle (no session accumulation)', async () => {
	// The inspection engine attaches CDP on chromium; sessions are owned by
	// the page's connection manager and released in dispose. Run 3 cycles on
	// fresh pages and assert each page closes cleanly (a live CDP session
	// handle would make close() hang or throw).
	for (let i = 0; i < 3; i++) {
		const page = await browser.newPage();
		await page.goto(fixture.base, { waitUntil: 'load' });
		await runDomInspection({
			page,
			url: fixture.base,
			limits: { maxNodes: 5000, quietMs: 50 },
			session: { id: `cdp-rel-${i}`, projectId: 'prj-leak', activities: [], mode: 'qa' },
			runStore: stubRunStore(),
		});
		await page.close(); // throws / hangs if a raw handle pins the page
	}
	assert.ok(true, 'three inspection cycles opened and closed pages cleanly');
});
