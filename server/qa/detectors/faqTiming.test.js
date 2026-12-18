import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { testInteractions } from './interactions.js';

// Match a common FAQ pattern: no button ID or expanded attribute. Its icon
// rotates on the button, while a separate text paragraph shows or hides.
async function exercise(t, mode) {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const page = await instance.newPage();
	const url = 'https://fixture.test/';
	let loads = 0;
	const clicks = [];
	await page.exposeFunction('recordClick', open => clicks.push(open));
	await page.route('**/*', route => {
		const repeat = loads > 1;
		const open = mode !== 'slow twice' && !(repeat && mode === 'wrong state');
		const answer = repeat && mode === 'new answer' ? 'This is a different answer.' : 'No experience required.';
		const row = `<div class="faq-item" data-faq="0"><button type="button" class="faq-btn">Do I need experience? <span>+</span></button>
			<p ${open ? '' : 'hidden'}>${answer}</p></div>`;
		return route.fulfill({ contentType: 'text/html', body: `
			<style>span { display:inline-block;transition:transform 700ms linear } .moved { transform:rotate(45deg) }</style>
			${repeat && mode === 'different animation' ? '<style>span {transition:opacity 700ms linear} .moved {opacity:.5}</style>' : ''}
			${repeat && mode === 'form' ? '<form>' + row + '</form>' : row}
			${repeat && mode === 'duplicate' ? row : ''}
			<script>
				const answer = document.querySelector('p');
				document.querySelector('button').onclick = () => {
					recordClick(!answer.hidden);
					if (${mode !== 'unchanged' && !(repeat && mode === 'no repeat effect')}) answer.hidden = !answer.hidden;
					document.querySelector('span').classList.toggle('moved');
					if (${!repeat || mode === 'slow twice'}) setTimeout(() => {
						const end = performance.now() + 285;
						while (performance.now() < end) {}
					}, 175);
				};
			</script>` });
	});
	const reload = async () => { loads++; await page.goto(url); };
	await reload();
	let captures = 0;
	const screenshot = page.screenshot.bind(page);
	page.screenshot = options => { captures++; return screenshot(options); };
	const result = await testInteractions(page, { url, viewport: 'desktop', browser: {
		interact: fn => fn(), blocked: () => {
			const pixels = ['pixel', 'mixed', 'repeat write', 'analytics'].includes(mode) ? clicks.length : 0;
			const analytics = mode === 'analytics' ? 2 * clicks.length : 0;
			const writes = mode === 'mixed' ? clicks.length : Number(mode === 'repeat write' && clicks.length > 1);
			return { policy: mode === 'blocked request' ? clicks.length : 0, write_blocked: analytics + pixels + writes,
				blockedPixelPosts: pixels, blockedAnalyticsPosts: analytics };
		} },
		readOnlyPublic: mode !== 'private', save: async () => 'shot', reload, loaders: false, limit: 1 });
	assert.equal(result.tested, 1);
	assert.equal(captures, 3);
	assert.doesNotMatch(JSON.stringify(result), /No experience required/);
	return { ...result, clicks, stutters: result.candidates.filter(c => c.detector === 'motion.janky_animation') };
}

test('a one-off delay closing an initially open FAQ is repeated without screenshots', async t => {
	const run = await exercise(t, 'once');
	assert.deepEqual(run.clicks, [true, true]);
	assert.equal(run.timingGap, undefined);
	assert.match(run.timings.join(' '), /Delay did not reproduce/);
	assert.equal(run.stutters.length, 0);
});

test('two slow openings of the same FAQ still report a stutter', async t => {
	const run = await exercise(t, 'slow twice');
	assert.deepEqual(run.clicks, [false, false]);
	assert.equal(run.timingGap, undefined);
	assert.match(run.timings.join(' '), /Delay reproduced/);
	assert.equal(run.stutters.length, 1);
	assert.match(run.stutters[0].actual, /Intervals over 50 ms: \d+\/\d+ with captures, \d+\/\d+ without captures/);
});

for (const mode of ['pixel', 'analytics']) test('refused tracking alone keeps local FAQ timing for ' + mode, async t => {
	const run = await exercise(t, mode);
	assert.deepEqual(run.clicks, [true, true]);
	assert.equal(run.timingGap, undefined);
	assert.match(run.timings.join(' '), /closing repeat without screenshots/);
	assert.equal(run.stutters.length, 0);
});

for (const mode of ['duplicate', 'new answer', 'wrong state', 'form', 'unchanged', 'private', 'blocked request', 'mixed', 'repeat write', 'no repeat effect', 'different animation']) {
	test('FAQ timing remains inconclusive for ' + mode, async t => {
		const run = await exercise(t, mode);
		assert.deepEqual(run.clicks, ['no repeat effect', 'different animation', 'repeat write'].includes(mode) ? [true, true] : [true]);
		assert.ok(run.timingGap);
		if (mode === 'repeat write') assert.match(run.timingGap, /request was blocked during the recheck/);
		if (mode === 'different animation') assert.match(run.timingGap, /different animation events/);
		assert.equal(run.stutters.length, 0);
	});
}
