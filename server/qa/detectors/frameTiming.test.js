import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { frameTiming, testInteractions } from './interactions.js';

test('frame timing uses the original limits on active intervals', () => {
	assert.equal(frameTiming([150, 50, 51, 100]).suspect, false);
	assert.equal(frameTiming([151]).suspect, true);
	assert.equal(frameTiming([51, 51, 51, 51]).suspect, true);
});

test('parallel toggle checks partition the original controls once and reject a changed peer', async t => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	for (const mismatch of [false, true]) {
		const page = await browser.newPage();
		const peer = await browser.newPage();
		const clicks = [];
		const load = (tab, count) => tab.setContent('<form id="outside"></form><button form="outside">Open unsafe</button>' +
			Array.from({ length: count }, (_, i) => `<button id="control${i}" onclick="this.dataset.hit='1'">Open ${i}</button>`).join(''));
		await load(page, 6);
		await load(peer, mismatch ? 5 : 6);
		const result = await testInteractions(page, { url: page.url(), viewport: 'desktop',
			browser: { interact: fn => fn(), activate: async target => {
				clicks.push([target.page() === peer, await target.innerText()]);
				await target.click();
			} },
			save: async () => 'shot', reload: () => load(page, 6), loaders: false, limit: 6,
			openPeer: async () => ({ page: peer, reload: () => load(peer, 6) }) });
		assert.equal(result.tested, 6);
		assert.equal(Boolean(result.partitioned), !mismatch);
		assert.equal(result.timingGap, undefined);
		assert.equal(peer.isClosed(), true);
		assert.deepEqual(clicks.map(([, text]) => text).sort(), Array.from({ length: 6 }, (_, i) => 'Open ' + i));
		assert.equal(clicks.filter(([other]) => other).length, mismatch ? 0 : 3);
		await page.close();
	}
});

test('a changed tab restores the original controls before clicking, without replaying an uncertain click', async t => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await browser.newPage();
	const peer = await browser.newPage();
	const clicks = [];
	let restores = 0;
	let peerRestores = 0;
	const load = tab => tab.setContent(Array.from({ length: 6 }, (_, i) =>
		`<button id="c${i}" onclick="this.dataset.clicked=1; if(this.id==='c0') document.getElementById('c2').remove(); if(this.id==='c1') document.getElementById('c0').remove()">Open ${i}</button>`).join(''));
	await Promise.all([load(page), load(peer)]);
	const result = await testInteractions(page, { url: page.url(), viewport: 'desktop',
		browser: { interact: fn => fn(), activate: async target => {
			const label = await target.innerText();
			clicks.push(label);
			await target.click();
			if (label === 'Open 5') throw Error('lost acknowledgement');
		} },
		save: async () => 'shot', reload: () => { restores++; return load(page); }, loaders: false, limit: 6,
		openPeer: async () => ({ page: peer, reload: () => { peerRestores++; return load(peer); } }) });
	assert.deepEqual(clicks.sort(), Array.from({ length: 6 }, (_, i) => 'Open ' + i));
	assert.equal(restores, 1);
	// Only the deliberately lost acknowledgement of Open 5 needs a peer reset.
	assert.equal(peerRestores, 1);
	assert.equal(result.tested, 5);
	assert.match(result.timingGap, /Open 5/);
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
	const result = await testInteractions(page, { url, viewport: 'desktop', browser: { interact: fn => fn() }, save: async () => 'shot', reload, loaders: false, limit: 1, readOnlyPublic: true });
	assert.equal(loads, mode === 'late' ? 1 : 2, 'only a timing repeat needs another page load');
	assert.equal(result.filmstrips.length, 1);
	return result;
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

test('a newly revealed button only excludes itself from the content comparison', async t => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await browser.newPage();
	for (const remove of [false, true]) {
		const reload = () => page.setContent(`<button id="show" aria-expanded="false">Open</button>
			<button hidden>New action</button>
			${Array.from({ length: 9 }, (_, i) => '<button>Action ' + i + '</button>').join('')}
			<script>show.onclick = () => {
				show.nextElementSibling.hidden = false;
				show.setAttribute('aria-expanded','true');
				if (${remove}) Array.from(document.querySelectorAll('button')).slice(-4).forEach(el=>el.remove());
			}</script>`);
		await reload();
		const result = await testInteractions(page, { url: page.url(), viewport: 'desktop',
			browser: { interact: fn => fn() }, save: async () => 'shot', reload, loaders: false, limit: 1 });
		assert.equal(result.tested, 1);
		assert.equal(result.candidates.some(item => item.detector === 'dom.content_lost_on_open'), remove);
	}
});

for (const mode of ['write', 'analytics', 'unchanged', 'private', 'mixed', 'unrelated']) test('menu with a refused request: ' + mode, async t => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await browser.newPage();
	const reload = () => page.setContent(`<button id="menu" aria-expanded="false">Menu</button>
		<nav hidden>Help</nav><script>
		menu.onclick = () => { if (${mode !== 'unchanged'}) {
			if (${mode !== 'unrelated'}) menu.setAttribute('aria-expanded','true');
			menu.nextElementSibling.hidden = false;
		}};
		</script>`);
	await reload();
	let attempts = 0;
	const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', readOnlyPublic: mode !== 'private',
		browser: { interact: async fn => { await fn(); attempts++; }, blocked: () => ({
			write_blocked: mode === 'mixed' ? 2 * attempts : attempts, blockedAnalyticsPosts: mode === 'write' ? 0 : attempts
		}) },
		save: async () => 'shot', reload, loaders: false, limit: 1 });
	assert.equal(result.tested, 1);
	assert.equal(attempts, 1);
	if (mode === 'analytics') {
		assert.equal(result.timingGap, undefined);
		assert.match(result.timings[0], /tracking blocked/);
		assert.equal(result.filmstrips.length, 1);
	} else if (mode === 'unrelated') {
		assert.match(result.timingGap, /could not be linked/);
		assert.equal(result.filmstrips.length, 1);
	} else {
		assert.match(result.timingGap, /request was blocked/);
		assert.equal(result.filmstrips.length, 0);
	}
	assert.equal(result.candidates.length, 0);
});
