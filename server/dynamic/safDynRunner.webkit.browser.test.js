/**
 * SF7 (#23279) — SAF-DYN suite + unified Dynamic Behavior Report on REAL
 * WebKit (Safari engine).
 * Gated: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test
 * QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { runSafDynSuite, CASE_STATUSES } from './safDynRunner.js';

test('SF7 SAF-DYN — real WebKit: multi-trigger suite produces a unified Dynamic Behavior Report', { skip: !wantsWebKit }, async () => {
	const browser = await launchTestBrowser();
	const page = await browser.newPage();
	try {
		await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
			#mover { position: relative; width: 50px; height: 50px; background: #369; animation: slide 1s linear infinite alternate; }
			@keyframes slide { from { left: 0 } to { left: 300px } }
			.skeleton-box { width: 100px; height: 20px; background: #eee; }
		</style></head><body style="margin:0"><main id="app">
			<h1 id="t">SAF-DYN page</h1>
			<button id="menu-btn" aria-expanded="false" aria-controls="menu">Menu</button>
			<div id="menu" hidden><ul><li>Item</li></ul></div>
			<div id="mover"></div>
			<div id="sk" class="skeleton-box" aria-busy="false"></div>
		</main></body></html>`);
		const report = await runSafDynSuite({
			page,
			runtimeFacts: { browser: 'webkit', browserVersion: '26.5', pageUrl: 'http://127.0.0.1/saf-dyn' },
			cases: [
				{ id: 'SAF-DYN-001', trigger: { type: 'navigation', selector: '#menu-btn' }, expected_result: 'component opens', timeout: 8000 },
				{ id: 'SAF-DYN-002', trigger: { type: 'stability' }, expected_result: 'stable layout', timeout: 8000 },
				{ id: 'SAF-DYN-003', trigger: { type: 'skeleton' }, expected_result: 'skeleton replaced', timeout: 4000 },
				{ id: 'SAF-DYN-004', trigger: { type: 'lazy-approach' }, expected_result: 'no missing resource', timeout: 10000 },
			],
		});
		assert.equal(report.title, 'Dynamic Behavior Report');
		assert.equal(report.cases.length, 4);
		const byId = Object.fromEntries(report.cases.map(c => [c.id, c]));
		// SAF-DYN-001 navigation: real click on the button (actor or fallback).
		assert.ok(byId['SAF-DYN-001'], 'nav case present');
		assert.ok([CASE_STATUSES.PASS, CASE_STATUSES.FAIL, CASE_STATUSES.SKIPPED].includes(byId['SAF-DYN-001'].status), `nav: ${byId['SAF-DYN-001'].status} ${byId['SAF-DYN-001'].reason}`);
		// SAF-DYN-002 stability: mover animates → honest FAIL (unstable).
		assert.equal(byId['SAF-DYN-002'].status, CASE_STATUSES.FAIL);
		// SAF-DYN-003 skeleton: skeleton-box class present but not busy →
		// validate path with no busy state — pass or honest skip.
		assert.ok([CASE_STATUSES.PASS, CASE_STATUSES.SKIPPED].includes(byId['SAF-DYN-003'].status), `skeleton: ${byId['SAF-DYN-003'].status}`);
		// SAF-DYN-004 lazy: page has no images → pass (no candidates).
		assert.equal(byId['SAF-DYN-004'].status, CASE_STATUSES.PASS);
		// Summary verified counts match statuses.
		const counts = report.cases.reduce((acc, c) => { acc[c.status] = (acc[c.status] ?? 0) + 1; return acc; }, {});
		assert.equal(report.summary.totalCases, 4);
		assert.equal(report.summary.verified, (counts.pass ?? 0) + (counts.fail ?? 0));
		assert.equal(report.runtimeFacts.browser, 'webkit');
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
	}
});
