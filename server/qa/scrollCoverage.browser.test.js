import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { scopedAdapters, scopedOutcome } from './scopedTools.js';

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

async function measure(t, body, tool = 'scroll') {
	const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
	t.after(() => page.close());
	await page.setContent('<!doctype html><style>body{margin:0}</style>' + body);
	const shots = [];
	const adapters = scopedAdapters({
		browser: { interact: action => action() },
		save: async (data, label) => { assert.ok(data?.length); shots.push(label); return 'shot-' + shots.length; }
	});
	const selection = { tool, section: 'document', sourceUrl: page.url(), runId: 'run', checkId: tool };
	const result = await adapters[tool].execute(selection, { page, signal: AbortSignal.timeout(7000) });
	const check = {};
	const outcome = scopedOutcome({ status: 'dispatched', selection, result }, check,
		{ viewport: page.viewportSize() }, 'chromium', assert.fail, {});
	assert.ok(!('shot' in result));
	return { page, outcome, check, shots };
}

test('large page reaches the actual bottom, restores a non-zero start and records a screenshot', async t => {
	const { page, outcome, check, shots } = await measure(t, '<main style="height:4000px"></main><script>scrollTo(0,300)</script>');
	assert.equal(outcome.tested, 1);
	assert.equal(await page.evaluate(() => scrollY), 300);
	assert.match(check.toolResult.actual, /300 → 3400 → 300/);
	assert.deepEqual(shots, ['scroll · target position']);
	assert.equal(check.artifactId, 'shot-1');
});

test('lazy loading is bounded, and continuously growing content stays unverified', async t => {
	for (const once of [true, false]) {
		const { page, outcome, check } = await measure(t, `<main style="height:2000px"></main>
			<script>addEventListener('scroll', () => {
				if (scrollY) document.querySelector('main').style.height = (document.body.offsetHeight+500)+'px';
			}, { once: ${once} });</script>`);
		assert.equal(await page.evaluate(() => scrollY), 0);
		assert.equal(outcome.tested, once ? 1 : 0);
		if (once) assert.match(check.toolResult.actual, /0 → 1900 → 0/);
		else assert.match(outcome.inconclusive, /Could not confirm/);
	}
});

test('locked scrolling and clipped horizontal overflow stay inconclusive with evidence', async t => {
	for (const [tool, css, reason] of [['scroll', 'overflow-y:hidden', /restricted/], ['layout', 'overflow-x:clip', /clipped/]]) {
		const { outcome, check } = await measure(t, '<style>html{' + css + '}</style><main style="width:1200px;height:2000px"></main>', tool);
		assert.equal(outcome.tested, 0);
		assert.match(outcome.inconclusive, reason);
		assert.equal(check.artifactId, 'shot-1');
	}
});
