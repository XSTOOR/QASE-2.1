/**
 * Phase 12 T4 — CSS/layout module, browser-driven.
 * Real page geometry: the fixture contains a 12×12px button (touch-target
 * violation) and a 2000px-wide div (horizontal overflow element). Metrics
 * and candidates must report the REAL measured sizes.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { collectLayoutFacts, layoutCandidates } from './cssLayout.js';
import { domModulesFor } from './modules.js';

const RUNS_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';
const FIXTURE = new URL('./fixtures/dom-fixture.html', import.meta.url).href;

(RUNS_BROWSER ? test : test.skip)('css layout: real geometry — 12×12 button flagged as small touch target, 2000px div as overflow', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		await page.goto(FIXTURE);
		const facts = await collectLayoutFacts(page);
		// The tiny button must be found with its REAL measured size.
		const tiny = facts.touchTargets.find(t => t.id === 'tiny-target');
		assert.ok(tiny, 'tiny-target found among small targets');
		assert.equal(tiny.width, 12, `measured width: ${tiny.width}`);
		assert.equal(tiny.height, 12, `measured height: ${tiny.height}`);
		assert.equal(tiny.tag, 'button');
		assert.ok(tiny.selectorPath.includes('#tiny-target'), `selector: ${tiny.selectorPath}`);
		// Real geometry on the fixture: browser-default styling makes the
		// nav links 17px tall and inputs 21px tall — those ARE genuine
		// below-24px findings, so they are legitimately flagged. The
		// fixture's intentionally-tiny button is among them.
		const flagged = new Set(facts.touchTargets.map(t => t.id ?? t.tag));
		assert.ok(flagged.has('tiny-target'), 'the 12×12 button is flagged');
		assert.ok(facts.touchTargets.length >= 5, `real small targets found: ${facts.touchTargets.length} (links/inputs are 17-21px tall)`);
		// The 2000px div is the cause of page-level overflow: page has no
		// horizontal scroller for the body but scrollWidth 2008 > viewport.
		const overflow = facts.horizontalOverflow.find(o => o.id === 'offscreen-overflow');
		assert.ok(overflow, `offscreen-overflow found: ${JSON.stringify(facts.horizontalOverflow)}`);
		assert.equal(overflow.width, 2000, `measured width: ${overflow.width}`);
		// Metrics are the real viewport.
		assert.equal(facts.metrics.viewport, '1280x800');
		assert.ok(facts.metrics.pageOverflowsViewport, 'page scrollWidth > viewport (fixture has the wide div)');
		// Candidates carry real geometry in the title and a stable dedup key.
		const candidates = layoutCandidates(facts, FIXTURE);
		const touchCandidate = candidates.find(c => c.detector === 'dom.css.small_touch_target' && /tiny-target/.test(c.selector));
		assert.ok(touchCandidate, 'touch-target candidate present');
		assert.match(touchCandidate.title, /12×12px/);
		assert.equal(touchCandidate.data.classification, 'potential_violation');
		assert.ok(touchCandidate.data.key.startsWith('dom-touch-'), 'dedup key namespace');
		assert.equal(touchCandidate.data.wcag[0].sc, '2.5.8');
		const overflowCandidate = candidates.find(c => c.detector === 'dom.css.horizontal_overflow_element');
		assert.ok(overflowCandidate, 'overflow candidate present');
		assert.match(overflowCandidate.actual, /x=2008/);
	} finally {
		await browser.close();
	}
});

(RUNS_BROWSER ? test : test.skip)('css layout module: runs under the orchestrator registry, honest metrics, no fabrication on a clean page', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		// A clean page: no tiny targets, no overflow.
		await page.setContent('<!DOCTYPE html><html><body><button style="width:44px;height:44px">OK</button></body></html>');
		const modules = domModulesFor();
		const css = modules.find(m => m.id === 'css_layout');
		assert.ok(css, 'css_layout registered');
		const { createSharedResults } = await import('./orchestrator.js');
		const result = await css.run({ page, url: 'about:blank', shared: createSharedResults() });
		assert.equal(result.status, 'completed');
		assert.equal(result.metrics.smallTouchTargetCount, 0, 'no small targets on a clean page');
		assert.equal(result.metrics.horizontalOverflowCount, 0, 'no overflow on a clean page');
		assert.equal(result.candidates.length, 0, 'no candidates fabricated');
		assert.equal(result.metrics.viewport, '1280x800', 'real viewport recorded');
	} finally {
		await browser.close();
	}
});

test('css layout: collectLayoutFacts failure propagates (no silent success) — module contract', async () => {
	const css = domModulesFor().find(m => m.id === 'css_layout');
	assert.ok(css);
	const badPage = { evaluate: async () => { throw new Error('evaluate failed'); } };
	await assert.rejects(css.run({ page: badPage, url: 'x', shared: { latest: () => {}, provide: async (n, c) => c() } }), /evaluate failed/);
});

(RUNS_BROWSER ? test : test.skip)('end-to-end: EXECUTORS.dom_engine runs both modules on the real fixture, css_layout findings flow as candidates', { timeout: 60_000 }, async () => {
	const { EXECUTORS } = await import('../executors.js');
	const { candidate } = await import('../findings.js');
	const { mergeCandidates } = await import('../findings.js');
	const browser = await chromium.launch();
	try {
		const persisted = [];
		const ctx = {
			browser,
			profile: { name: 'desktop' },
			open: async url => {
				const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
				await page.goto(url);
				return { page, log: { mainResponse: { status: 200, headers: {} } } };
			},
			deadline: Date.now() + 30_000,
			signal: null,
			save: () => {},
			model: { page: () => null },
			signedIn: false,
			isSignInPage: () => false,
			isLoginUrl: () => false,
			origin: 'https://x/',
			start: 'https://x/',
			domEngine: true,
			domCoverage: {},
			a11yProjectId: 'p1',
			a11yRunId: 'r1',
			saveArtifact: async (text, fileName) => { persisted.push({ text, fileName }); return 'A'; }
		};
		const result = await EXECUTORS.dom_engine(ctx, { id: 's1', targets: [FIXTURE] });
		assert.equal(result.tested, 1);
		// css_layout emits REAL findings on the fixture (tiny button + the
		// 17-21px browser defaults) — all candidate()-normalized.
		assert.ok(result.candidates.length >= 5, `candidates: ${result.candidates.length}`);
		for (const c of result.candidates) {
			assert.ok(typeof c.fingerprint === 'string' && c.fingerprint.length === 24, 'candidate() normalized');
			assert.ok(/^(dom)\./.test(c.detector) || /^dom\.css\./.test(c.detector), `detector: ${c.detector}`);
			assert.ok(['dom.css.small_touch_target', 'dom.css.horizontal_overflow_element'].includes(c.detector), `known detector: ${c.detector}`);
		}
		// Distinct elements stay distinct after merge (same dedup key only if
		// same selector+size).
		assert.ok(mergeCandidates(result.candidates).length >= 3, 'distinct defects stay distinct');
		// Audit artifact records both modules completed.
		assert.equal(persisted.length, 1);
		const record = JSON.parse(persisted[0].text);
		assert.equal(record.status, 'completed');
		assert.equal(record.modules.snapshot, 'completed');
		assert.equal(record.modules.css_layout, 'completed');
		assert.ok(record.metrics.css_layout.smallTouchTargetCount >= 5, `small targets recorded: ${record.metrics.css_layout.smallTouchTargetCount}`);
		assert.equal(record.metrics.css_layout.horizontalOverflowCount, 1, 'the 2000px div recorded');
	} finally {
		await browser.close();
	}
});

(RUNS_BROWSER ? test : test.skip)('inner scroller: wide content inside a scrollable container is NOT an overflow finding (reviewer WARN fix)', { timeout: 60_000 }, async () => {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		await page.setContent(`<!DOCTYPE html><html><body>
			<div style="overflow-x:auto;width:300px"><table style="width:2000px"><tbody><tr><td>wide</td></tr></tbody></table></div>
		</body></html>`);
		const facts = await collectLayoutFacts(page);
		assert.equal(facts.horizontalOverflow.length, 0, `inner-scroller content not flagged: ${JSON.stringify(facts.horizontalOverflow)}`);
		assert.equal(facts.metrics.pageOverflowsViewport, false, 'page itself does not overflow');
		// The scroller container itself is a normal 300px element — not flagged.
		assert.equal(facts.touchTargets.length, 0);
	} finally {
		await browser.close();
	}
});
