import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { frameTiming, testInteractions } from './interactions.js';

test('frame timing uses the original limits on active intervals', () => {
	assert.equal(frameTiming([150, 50, 51, 100]).suspect, false);
	assert.equal(frameTiming([151]).suspect, true);
	assert.equal(frameTiming([51, 51, 51, 51]).suspect, true);
});

async function exercise(t, mode) {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await browser.newPage();
	let loads = 0;
	await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `
		<style>@keyframes appear {from{opacity:.1}to{opacity:1}} #answer{animation:appear 700ms linear}</style>
		<button type="button" id="q" aria-controls="answer" aria-expanded="false">Open answer</button>
		<p hidden id="answer">This is the visible answer</p>
		<script>
		q.onclick=()=>{
			q.setAttribute('aria-expanded','true');
			answer.hidden=false;
			if (${mode === 'always' || loads === 1}) setTimeout(()=>{
				const end = performance.now()+285;
				while(performance.now()<end) {}
			},${mode === 'late' ? 920 : 180});
		}
		</script>` }));
	const url = 'https://fixture.test/';
	const reload = async () => { loads++; await page.goto(url); };
	await reload();
	return testInteractions(page, { url, viewport: 'desktop', browser: { interact: fn => fn() }, save: async () => 'shot', reload, loaders: false, limit: 1 });
}

test('a stalled frame after the panel animation ends is excluded', async t => {
	const result = await exercise(t, 'late');
	assert.ok(result.timings.length);
	assert.equal(result.candidates.some(i => i.detector === 'motion.janky_animation'), false);
});

test('a one-off delay is measured a second time without screenshots', async t => {
	const result = await exercise(t, 'once');
	assert.match(result.timings.join(' '), /Delay did not reproduce/);
	assert.equal(result.candidates.some(i => i.detector === 'motion.janky_animation'), false);
});

test('two slow openings retain a stutter candidate', async t => {
	const result = await exercise(t, 'always');
	assert.match(result.timings.join(' '), /Delay reproduced/);
	assert.ok(result.candidates.some(i => i.detector === 'motion.janky_animation'));
});
