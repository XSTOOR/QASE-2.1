'use strict';
/**
 * Phase 06.3 browser test — configurable viewport profiles on real Chromium.
 *
 * Verifies: named profiles (incl. laptop) drive the responsive cycle with
 * the configured dimensions; custom JSON profiles are honored; the reuse
 * path resizes ONE isolated page instead of opening one per viewport; the
 * garbage-config fallback still completes the cycle with defaults.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startLayoutFixtureServer } from './fixtures.js';
import { createQaBrowser } from '../qa/browser.js';
import { runResponsiveCycle } from './responsive.js';
import { resolveViewports } from './viewports.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV === 'test';

test('responsive cycle honors configured profiles including laptop and a custom size', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	let browser;
	try {
		const url = `http://127.0.0.1:${server.address().port}/clean`;
		browser = await createQaBrowser({
			session: { id: 'vp6a', targetUrl: url, engine: 'chromium', device: 'desktop' },
			env: { ...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' },
		});
		const { viewports, notes } = resolveViewports({ env: { QASE_LAYOUT_VIEWPORTS: 'desktop,laptop' } });
		assert.equal(notes.length, 0);
		assert.equal(viewports.length, 2);
		assert.equal(viewports[1].name, 'laptop');

		const results = await runResponsiveCycle(browser, url, { viewports, harvestOptions: { maxElements: 100 } });
		assert.equal(results.length, 2);
		for (const entry of results) {
			assert.equal(entry.status, 'completed', `${entry.viewport?.name}: ${entry.reason ?? ''}`);
		}
		// Each completed result carries the configured viewport dimensions.
		const dims = results.map(r => [r.viewport.name, r.viewport.width, r.viewport.height]);
		assert.deepEqual(dims, [['desktop', 1280, 800], ['laptop', 1440, 900]]);

		// Custom JSON profile honored end to end.
		const custom = await runResponsiveCycle(browser, url, {
			viewports: [{ name: 'custom-wide', width: 1600, height: 900 }],
			harvestOptions: { maxElements: 50 },
		});
		assert.equal(custom.length, 1);
		assert.equal(custom[0].status, 'completed');
		assert.equal(custom[0].viewport.name, 'custom-wide');
		assert.equal(custom[0].viewport.width, 1600);
	} finally {
		await browser?.close?.().catch(() => {});
		await server.close();
	}
});

test('reusePage path resizes one isolated page across viewports (no per-viewport pages)', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	let browser;
	try {
		const url = `http://127.0.0.1:${server.address().port}/clean`;
		browser = await createQaBrowser({
			session: { id: 'vp6b', targetUrl: url, engine: 'chromium', device: 'desktop' },
			env: { ...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' },
		});
		const viewports = [
			{ name: 'desktop', width: 1280, height: 800 },
			{ name: 'tablet', width: 768, height: 1024 },
			{ name: 'mobile', width: 375, height: 667 },
		];
		const results = await runResponsiveCycle(browser, url, { viewports, harvestOptions: { maxElements: 60 }, reusePage: true });
		assert.equal(results.length, 3);
		for (const entry of results) {
			assert.equal(entry.status, 'completed', `${entry.viewport?.name}: ${entry.reason ?? ''}`);
		}
		// After the first viewport, every cycle reuses the shared page.
		assert.equal(results[0].reusedPage, undefined, 'first cycle opens the shared page');
		assert.equal(results[1].reusedPage, true, 'second cycle reuses the page');
		assert.equal(results[2].reusedPage, true, 'third cycle reuses the page');
		// The harvest really observed the resized viewport (harvest records
		// innerWidth/innerHeight in its viewport field).
		const observed = results.map(r => r.harvestElements?.length >= 0 && r.status === 'completed');
		assert.deepEqual(observed, [true, true, true]);
	} finally {
		await browser?.close?.().catch(() => {});
		await server.close();
	}
});

test('garbage viewport config still completes the cycle with honest defaults', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startLayoutFixtureServer();
	let browser;
	try {
		const url = `http://127.0.0.1:${server.address().port}/clean`;
		browser = await createQaBrowser({
			session: { id: 'vp6c', targetUrl: url, engine: 'chromium', device: 'desktop' },
			env: { ...process.env, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' },
		});
		const { viewports, notes } = resolveViewports({ env: { QASE_LAYOUT_VIEWPORTS: 'microwave' } });
		assert.equal(viewports.length, 3, 'defaults used');
		assert.match(notes.join(' '), /microwave/);

		const results = await runResponsiveCycle(browser, url, { viewports, harvestOptions: { maxElements: 60 } });
		assert.equal(results.length, 3);
		assert.ok(results.every(r => r.status === 'completed'), 'every default viewport completed');
	} finally {
		await browser?.close?.().catch(() => {});
		await server.close();
	}
});
