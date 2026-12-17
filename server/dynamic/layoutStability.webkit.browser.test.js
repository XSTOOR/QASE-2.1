/**
 * SF6 (#23278) — layout stability on REAL WebKit (Safari engine).
 * Gated: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test
 * QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { measureLayoutStability, STABILITY_STATUSES } from './layoutStability.js';

test('SF6 layout stability — real WebKit: still page reports stable via geometry approximation (never official CLS)', { skip: !wantsWebKit }, async () => {
	const browser = await launchTestBrowser();
	const page = await browser.newPage();
	try {
		await page.setContent('<!doctype html><html><body style="margin:0"><main id="app"><h1 id="t">Still</h1><p id="p" style="height:200px">Content</p></main></body></html>');
		const r = await measureLayoutStability({ page, options: { maxPasses: 3, passIntervalMs: 120 } });
		assert.equal(r.status, STABILITY_STATUSES.STABLE, `status: ${r.status} (${r.reason})`);
		assert.equal(r.method, 'geometry-approximation');
		assert.ok(r.samples >= 2);
		assert.ok(r.note.includes('Not official CLS'));
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
	}
});

test('SF6 layout stability — real WebKit: animating element reports unstable honestly', { skip: !wantsWebKit }, async () => {
	const browser = await launchTestBrowser();
	const page = await browser.newPage();
	try {
		await page.setContent(`<!doctype html><html><head><style>
			#mover { position: relative; width: 50px; height: 50px; background: #369; animation: slide 1s linear infinite alternate; }
			@keyframes slide { from { left: 0 } to { left: 300px } }
		</style></head><body><main id="app"><h1 id="t">Shift</h1><div id="mover"></div></main></body></html>`);
		const r = await measureLayoutStability({ page, options: { maxPasses: 5, passIntervalMs: 200 } });
		assert.equal(r.status, STABILITY_STATUSES.UNSTABLE, `status: ${r.status} (${r.reason})`);
		assert.ok(r.movers.length >= 1, 'at least the mover listed');
		assert.ok(r.movers.some(m => m.selector === '#mover'), 'mover identified');
		assert.equal(r.method, 'geometry-approximation');
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
	}
});
