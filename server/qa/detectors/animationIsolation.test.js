import { createAnimationTiming } from '../animationTiming.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQaBrowser, VIEWPORTS } from '../browser.js';
import { testInteractions } from './interactions.js';

// Simulate capture contention deterministically. A sibling tab requests an
// evidence image during each opening. Its completion triggers a controlled
// stall, so an overlapping capture would implicate even the smooth fixture.
for (const slow of [false, true]) test('timing recheck isolates sibling captures on a ' + (slow ? 'slow' : 'smooth') + ' disclosure', async t => {
	const browser = await createQaBrowser({ session: { engine: 'chromium', targetUrl: 'https://fixture.test/' },
		limitPageLoads: () => true });
	t.after(() => browser.close());
	const { page } = await browser.openPage(VIEWPORTS.desktop);
	const { page: peer } = await browser.openPage(VIEWPORTS.desktop);
	await peer.setContent('<p>Other evidence</p>');
	const captures = [], overlaps = [];
	const load = () => page.setContent(`
		<style>@keyframes reveal {from{opacity:.2}to{opacity:1}} #answer {animation:reveal 900ms linear}</style>
		<button type="button" id="toggle" aria-expanded="false" aria-controls="answer">Open details</button>
		<p hidden id="answer">Visible answer</p>
		<script>
			window.stall = () => {
				const end = performance.now() + 285;
				while (performance.now() < end) {}
			};
			toggle.onclick = () => {
				answer.hidden = false;
				toggle.setAttribute('aria-expanded', 'true');
				if (${slow}) setTimeout(window.stall, 210);
			};
		</script>`);
	await load();
	const activate = async control => {
		await control.click();
		captures.push((async () => {
			await peer.waitForTimeout(140);
			const shot = await peer.screenshot({ type: 'jpeg' });
			const active = await page.evaluate(() => {
				const running = document.getAnimations().some(a => a.playState === 'running');
				if (running) window.stall();
				return running;
			});
			overlaps.push(active);
			return shot.length;
		})());
	};
	const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', limit: 1, loaders: false,
		readOnlyPublic: true, browser: { ...browser, activate }, save: async () => 'shot', reload: load });
	const images = await Promise.all(captures);
	assert.equal(result.tested, 1);
	assert.equal(result.filmstrips[0].frames.length, 3);
	assert.equal(images.length, 2);
	assert.ok(images.every(size => size > 0));
	assert.equal(result.timingGap, undefined);
	assert.equal(result.candidates.filter(c => c.detector === 'motion.janky_animation').length, Number(slow), result.timings.join(' '));
	assert.deepEqual(overlaps, [true, false]);
});

// Capture work may overlap other captures, but a measurement must have a
// quiet window, including when another page needs to recheck a delay.
test('animation windows wait for the entire filmstrip and release all work after errors', { timeout: 3000 }, async () => {
	const timing = createAnimationTiming();
	const events = [];
	const page = {};
	const first = timing.filmstrip(page, async () => {
		events.push('strip');
		await Promise.resolve();
		await timing.capture(page, () => events.push('frame'));
		throw new Error('capture failed');
	});
	const second = timing.measure(async () => {
		events.push('repeat 1');
		await Promise.resolve();
		events.push('end 1');
		throw new Error('changed control');
	});
	const third = timing.measure(() => events.push('repeat 2'));
	const last = timing.capture({}, () => events.push('evidence'));
	const statuses = await Promise.allSettled([first, second, third, last]);
	assert.deepEqual(statuses.map(x => x.status), ['rejected', 'rejected', 'fulfilled', 'fulfilled']);
	assert.deepEqual(events, ['strip', 'frame', 'repeat 1', 'end 1', 'repeat 2', 'evidence']);
});

test('new page loads defer while a recheck runs, preserving the navigation deadline', async t => {
	const targetUrl = 'http://127.0.0.1/';
	const browser = await createQaBrowser({ session: { targetUrl }, limitPageLoads: () => true,
		env: { NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
	t.after(() => browser.close());
	const started = [];
	const load = (id, timeoutMs) => browser.goto({
		isClosed: () => false,
		async goto() { started.push(id); throw new Error('fixture loaded'); }
	}, targetUrl, {}, { timeoutMs });
	const repeat = browser.interact(() => new Promise(resolve => setTimeout(resolve, 80)), { measureAnimation: true });
	const settled = await Promise.allSettled([load(1, 5), load(2, 3000), repeat]);
	assert.deepEqual(started, [2]);
	assert.match(settled[0].reason.message, /deadline/);
	assert.match(settled[1].reason.message, /fixture loaded/);
});

test('a visibility interruption makes a measured transition inconclusive', async t => {
	const browser = await createQaBrowser({ session: { targetUrl: 'https://fixture.test/' } });
	t.after(() => browser.close());
	const { page } = await browser.openPage(VIEWPORTS.desktop);
	const load = () => page.setContent(`
		<style>@keyframes show {from{opacity:0}to{opacity:1}} #answer {animation:show 700ms linear}</style>
		<button type="button" id="toggle" aria-expanded="false" aria-controls="answer">Open details</button>
		<p hidden id="answer">Visible answer</p>
		<script>
			toggle.onclick = () => {
				answer.hidden = false;
				toggle.setAttribute('aria-expanded', 'true');
				setTimeout(() => {
					Object.defineProperty(document, 'hidden', {configurable:true,value:true});
					document.dispatchEvent(new Event('visibilitychange'));
					setTimeout(() => {
						delete document.hidden;
						document.dispatchEvent(new Event('visibilitychange'));
					}, 80);
				}, 160);
			};
		</script>`);
	await load();
	const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', limit: 1, loaders: false,
		readOnlyPublic: true, browser, save: async () => 'shot', reload: load });
	assert.equal(result.tested, 1);
	assert.match(result.timingGap ?? '', /visibility/);
	assert.equal(result.candidates.some(c => c.detector === 'motion.janky_animation'), false);
});
