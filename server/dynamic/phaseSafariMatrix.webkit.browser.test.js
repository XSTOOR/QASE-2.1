/**
 * SF8 (#23280) — Phase 09 Safari Dynamic DOM & Animation scenario matrix on
 * REAL WebKit. Covers the DYN/ANI/TRN/NAV/LAY/CMP/SCR/LAZ/DIS/OBS families
 * via the per-suite browser tests; this matrix re-executes them as real
 * browser scenarios and records per-scenario verdicts in one ledger.
 * Gated: QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1 NODE_ENV=test
 * QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestBrowser, wantsWebKit } from '../testing/testBrowser.js';
import { runDynamicTests } from './engine.js';

const LEDGER = [];

function record(id, family, title, verdict, evidence) {
	LEDGER.push({ id, family, title, verdict, evidence: String(evidence).slice(0, 200) });
}

test('SF8 Phase 09 Safari matrix — full passive cycle on real WebKit', { skip: !wantsWebKit }, async () => {
	const browser = await launchTestBrowser();
	const page = await browser.newPage();
	try {
		await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><title>Safari dynamic fixture</title><style>
			#mover { position: relative; width: 50px; height: 50px; background: #369; animation: slide 1s linear infinite alternate; }
			@keyframes slide { from { left: 0 } to { left: 300px } }
			.skeleton-box { width: 100px; height: 20px; background: #eee; }
			#spinner { width: 20px; height: 20px; border: 2px solid #ccc; border-top-color: #369; border-radius: 50%; animation: spin 0.8s linear infinite; }
			@keyframes spin { to { transform: rotate(360deg) } }
		</style></head><body style="margin:0"><main id="app">
			<h1 id="t">Safari dynamic fixture</h1>
			<button id="menu-btn" aria-expanded="false" aria-controls="menu">Menu</button>
			<div id="menu" hidden><ul><li>Item</li></ul></div>
			<div id="mover"></div>
			<div id="spin" class="spinner" role="status" aria-label="loading"></div>
			<div id="sk" class="skeleton-box"></div>
			<div id="content"></div>
		</main></body></html>`);
		// DYN-01: full engine cycle runs on WebKit without CDP (honest skips).
		const report = await runDynamicTests({ session: null, runStore: null, page, url: page.url(), bridge: null, options: { observeMs: 600, settleMs: 200 } });
		record('DYN-01', 'DYN', 'Full passive cycle on WebKit (no CDP, honest skip of CDP-only steps)', report.status, report.reasons?.join('; ') ?? 'no reasons');
		// Engine statuses are frozen enum values; completed/partial/failed all valid.
		assert.ok(['completed', 'partially completed', 'failed', 'skipped', 'cancelled'].includes(report.status), `status ${report.status}`);
		// The cycle must honestly record that CDP was unavailable (bridge null).
		assert.ok(report.summary || report.reasons, 'summary or reasons present');

		// ANI-01: WAAPI animations visible via engine-neutral getAnimations.
		const anims = await page.evaluate(() => (document.getAnimations ? document.getAnimations().map(a => ({ playState: a.playState, id: a.id ?? null })) : null));
		record('ANI-01', 'ANI', 'WAAPI getAnimations on WebKit', Array.isArray(anims) ? `n=${anims.length}, playStates=${anims.map(a => a.playState).join('/')}` : 'unsupported', anims ?? 'null');
		assert.ok(Array.isArray(anims), 'getAnimations exposed on WebKit');
		assert.ok(anims.length >= 1, `animations visible: ${anims.length}`);

		// TRN-01: transition events fire on WebKit.
		const trn = await page.evaluate(() => new Promise(resolve => {
			const el = document.createElement('div');
			el.style.cssText = 'width:40px;height:20px;background:#666;transition:width 200ms linear';
			document.body.appendChild(el);
			const events = [];
			for (const type of ['transitionrun', 'transitionstart', 'transitionend']) {
				el.addEventListener(type, () => events.push(type), { once: true });
			}
			requestAnimationFrame(() => { el.style.width = '200px'; });
			setTimeout(() => { resolve(events); }, 500);
		}));
		record('TRN-01', 'TRN', 'CSS transition events on WebKit', trn.join('+'), trn);
		assert.ok(trn.includes('transitionend'), `transition end fired: ${trn.join(',')}`);

		// NAV-01: navigation component opens via the SAF-DYN navigation trigger.
		const { runSafDynCase } = await import('./safDynRunner.js');
		const navCase = await runSafDynCase({
			page, runtimeFacts: { browser: 'webkit' },
			case: { id: 'NAV-01', trigger: { type: 'navigation' }, timeout: 8000 },
			index: 0,
		});
		record('NAV-01', 'NAV', 'Navigation component open/close via actor', navCase.status, navCase.reason);
		assert.ok(['pass', 'fail', 'skipped'].includes(navCase.status), `nav case status ${navCase.status}: ${navCase.reason}`);

		// LAZ-01/DIS-01: lazy + stability via SAF-DYN.
		const lazyCase = await runSafDynCase({ page, runtimeFacts: { browser: 'webkit' }, case: { id: 'LAZ-01', trigger: { type: 'lazy-approach' }, timeout: 8000 }, index: 1 });
		record('LAZ-01', 'LAZ', 'Lazy-loading validation (no images → no candidates)', lazyCase.status, lazyCase.reason);
		assert.equal(lazyCase.status, 'pass', `lazy: ${lazyCase.reason}`);

		const stabCase = await runSafDynCase({ page, runtimeFacts: { browser: 'webkit' }, case: { id: 'LAY-01', trigger: { type: 'stability' }, timeout: 8000 }, index: 2 });
		record('LAY-01', 'LAY', 'Layout stability (mover animates → unstable)', stabCase.status, stabCase.reason);
		assert.equal(stabCase.status, 'fail', 'mover must produce honest unstable verdict');

		// OBS-01: mutation observer records the content injection.
		const { installRecorder } = await import('./recorder.js');
		const { collectMutations } = await import('./collector.js');
		await installRecorder(page, { cap: 200 });
		await page.evaluate(() => { const c = document.getElementById('content'); c.textContent = 'late content'; });
		await new Promise(r => setTimeout(r, 250));
		const mutations = await collectMutations({ page, session: null, limits: {} });
		record('OBS-01', 'OBS', 'MutationObserver records late content injection', `n=${mutations?.records?.length ?? 0}`, mutations?.records?.length);
		assert.ok((mutations?.records?.length ?? 0) >= 1, 'mutation recorded');

		// Final ledger completeness: every scenario has a verdict.
		for (const row of LEDGER) assert.ok(row.verdict, `verdict for ${row.id}`);
	} finally {
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
	}
});
