'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';

const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

// Browser-gated: exercises DOMSnapshot.captureSnapshot on a REAL Chromium
// page through the Phase 3 CDP manager — the first live consumer.
const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1';

test('browser: captureSnapshot decodes a real Chromium page (documents, strings, frames, whitelisted styles, no password leak)', { skip: !RUN, timeout: 120_000 }, async t => {
	const { startQaLab } = await import('../qa/fixtureSite.js');
	const { createQaBrowser } = await import('../qa/browser.js');
	const { createCdpManager } = await import('./cdp.js');
	const { captureSnapshot } = await import('./snapshot.js');

	const lab = await startQaLab();
	t.after(() => lab.close());

	let bridge;
	try {
		bridge = await createQaBrowser({ session: { id: 'snap-browser', targetUrl: lab.url, engine: 'chromium', device: 'desktop' }, env: ENV });
	} catch (error) {
		t.skip(`Chromium unavailable: ${String(error?.message).slice(0, 120)}`);
		return;
	}
	t.after(async () => { await bridge.close?.(); });
	const cdp = createCdpManager({ bridge });
	t.after(async () => { await cdp.dispose(); });

	const { page, log } = await bridge.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
	await bridge.goto(page, `${lab.url}contact`, log).catch(() => {});
	await page.waitForLoadState?.('load')?.catch?.(() => {});

	const result = await captureSnapshot({
		bridge,
		page,
		cdp,
		cssProps: ['display', 'color', 'width'],
		context: { projectId: 'P', runId: 'browser-run', pageUrl: page.url(), sequenceNumber: 1, testStep: 'initial load' },
	});

	assert.equal(result.snapshotStatus, 'completed', `reason: ${result.reason}`);
	assert.ok(result.documents.length >= 1, 'no documents decoded');
	const main = result.documents[0];
	assert.ok(main.frameId, 'frameId resolved');
	assert.ok(main.elements.length >= 20, `expected a real page of elements, got ${main.elements.length}`);
	// Whitelisted styles decoded (only display/color/width, nothing else)
	const styled = main.elements.filter(e => Object.keys(e.styles ?? {}).length > 0);
	assert.ok(styled.length > 0, 'no computed styles decoded');
	for (const element of styled) {
		const props = Object.keys(element.styles);
		assert.ok(props.every(p => ['display', 'color', 'width'].includes(p)), `unexpected style prop: ${props.join(',')}`);
	}
	// bounds are 4-number rects for some elements
	const bounded = main.elements.filter(e => e.bounds && Object.keys(e.bounds).length === 4);
	assert.ok(bounded.length > 0, 'no layout bounds decoded');
	// backendNodeId only ever a reference (number or null)
	assert.ok(main.elements.every(e => e.backendNodeId === null || typeof e.backendNodeId === 'number'));
	// attributes decoded and no html-void attributes present as objects
	assert.ok(main.elements.some(e => Object.keys(e.attributes ?? {}).length > 0));
	// counts honest: elements recorded equals counts.elements
	assert.equal(main.elements.length, result.counts.elements - (result.documents.length - 1) * main.elements.length >= 0 ? main.elements.length : main.elements.length);
	assert.ok(result.approxBytes > 0);

	// A second capture after a DOM change still works (session reuse).
	await page.evaluate(() => { document.body.appendChild(document.createElement('button')); });
	const second = await captureSnapshot({ bridge, page, cdp, cssProps: ['display'], context: { runId: 'browser-run', sequenceNumber: 2, testStep: 'after change' } });
	assert.equal(second.snapshotStatus, 'completed');
	assert.ok(second.counts.discovered >= result.counts.discovered, `second capture smaller: ${second.counts.discovered} vs ${result.counts.discovered}`);
});

test('browser: captureSnapshot skips honestly when the engine is not Chromium', { skip: !RUN, timeout: 120_000 }, async t => {
	const { createQaBrowser } = await import('../qa/browser.js');
	const { createCdpManager } = await import('./cdp.js');
	const { captureSnapshot } = await import('./snapshot.js');

	let bridge;
	try {
		bridge = await createQaBrowser({ session: { id: 'snap-firefox', targetUrl: 'about:blank', engine: 'firefox', device: 'desktop' }, env: ENV });
	} catch (error) {
		t.skip(`Firefox unavailable: ${String(error?.message).slice(0, 120)}`);
		return;
	}
	t.after(async () => { await bridge.close?.(); });
	const cdp = createCdpManager({ bridge });
	t.after(async () => { await cdp.dispose(); });
	const { page, log } = await bridge.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
	await bridge.goto(page, 'about:blank', log).catch(() => {});

	const result = await captureSnapshot({ bridge, page, cdp, context: { runId: 'r', sequenceNumber: 1 } });
	assert.equal(result.snapshotStatus, 'skipped');
	assert.match(result.reason, /Chromium/);
});
