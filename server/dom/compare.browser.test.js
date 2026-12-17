'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';

const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };
const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1';

/**
 * Browser-gated: two REAL Chromium DOM snapshots around a DOM change,
 * compared by the Phase 4.2 engine. Proves the full capture → fingerprint →
 * compare chain on live pages, not synthetic fixtures.
 */
test('browser: real snapshots before/after a DOM change compare into structured changes', { skip: !RUN, timeout: 120_000 }, async t => {
	const { startQaLab } = await import('../qa/fixtureSite.js');
	const { createQaBrowser } = await import('../qa/browser.js');
	const { createCdpManager } = await import('./cdp.js');
	const { captureSnapshot } = await import('./snapshot.js');
	const { compareSnapshots } = await import('./compare.js');

	const lab = await startQaLab();
	t.after(() => lab.close());

	let bridge;
	try {
		bridge = await createQaBrowser({ session: { id: 'cmp-browser', targetUrl: lab.url, engine: 'chromium', device: 'desktop' }, env: ENV });
	} catch (error) {
		t.skip(`Chromium unavailable: ${String(error?.message).slice(0, 120)}`);
		return;
	}
	t.after(async () => { await bridge.close?.(); });
	const cdp = createCdpManager({ bridge });
	t.after(async () => { await cdp.dispose(); });

	const { page, log } = await bridge.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
	await bridge.goto(page, `${lab.url}contact`, log).catch(() => {});

	const before = await captureSnapshot({ bridge, page, cdp, cssProps: ['display', 'visibility', 'color', 'width'], context: { projectId: 'P', runId: 'cmp', sequenceNumber: 1, testStep: 'baseline' } });
	assert.equal(before.snapshotStatus, 'completed', before.reason);

	// A real DOM change: append a new element, retext another, toggle a style.
	await page.evaluate(() => {
		const added = document.createElement('div');
		added.id = 'qase-cmp-added';
		added.textContent = 'Injected by the comparison test';
		document.body.appendChild(added);
		const heading = document.querySelector('h1, h2');
		if (heading) heading.style.color = 'rgb(12, 34, 56)';
	});
	await page.waitForTimeout(200); // let style settle

	const after = await captureSnapshot({ bridge, page, cdp, cssProps: ['display', 'visibility', 'color', 'width'], context: { projectId: 'P', runId: 'cmp', sequenceNumber: 2, testStep: 'after mutation' } });
	assert.equal(after.snapshotStatus, 'completed', after.reason);

	const result = compareSnapshots(before, after);
	assert.equal(result.status, 'completed', result.reason);
	assert.ok(result.counts.total > 0, 'expected at least one change from a real mutation');

	// The injected element shows up as an addition (primary #qase-cmp-added).
	const added = result.changes.find(c => c.changeType === 'added' && c.newValue?.attributes?.id === 'qase-cmp-added');
	assert.ok(added, `changes: ${types(result).join(',')}`);
	assert.equal(added.changeType, 'added');

	// Identical second comparison short-circuits (content hash equal).
	const rerun = compareSnapshots(after, after);
	assert.equal(rerun.status, 'completed');
	assert.equal(rerun.counts.total, 0);
	assert.equal(rerun.shortCircuited, true);

	// No change record may carry matchConfidence outside the taxonomy.
	// Phase 05.2: added/removed changes are honestly 'no-match' (one-sided),
	// matched pairs carry high/medium/low, ambiguous never reaches changes.
	for (const change of result.changes) {
		assert.ok(['high', 'medium', 'low', 'no-match', 'ambiguous'].includes(change.matchConfidence), `bad confidence ${change.matchConfidence}`);
	}
	function types(r) { return r.changes.map(c => c.changeType); }
});

test('browser: unrelated pages compare to skipped, never a fabricated diff', { skip: !RUN, timeout: 120_000 }, async t => {
	const { startQaLab } = await import('../qa/fixtureSite.js');
	const { createQaBrowser } = await import('../qa/browser.js');
	const { createCdpManager } = await import('./cdp.js');
	const { captureSnapshot } = await import('./snapshot.js');
	const { compareSnapshots } = await import('./compare.js');

	const lab = await startQaLab();
	t.after(() => lab.close());
	const bridge = await createQaBrowser({ session: { id: 'cmp-cross', targetUrl: lab.url, engine: 'chromium', device: 'desktop' }, env: ENV });
	t.after(async () => { await bridge.close?.(); });
	const cdp = createCdpManager({ bridge });
	t.after(async () => { await cdp.dispose(); });

	const { page, log } = await bridge.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
	await bridge.goto(page, `${lab.url}contact`, log).catch(() => {});
	const contact = await captureSnapshot({ bridge, page, cdp, cssProps: ['display'], context: { runId: 'cmp2', sequenceNumber: 1 } });
	await bridge.goto(page, `${lab.url}search`, log).catch(() => {});
	const search = await captureSnapshot({ bridge, page, cdp, cssProps: ['display'], context: { runId: 'cmp2', sequenceNumber: 2 } });

	const result = compareSnapshots(contact, search);
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /unrelated documents/);
	assert.equal(result.counts.total, 0);
});
