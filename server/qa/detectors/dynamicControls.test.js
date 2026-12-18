import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { testInteractions } from './interactions.js';

test('an entry dialog and deferred buttons share the discovery window without displacing a step', async t => {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const page = await instance.newPage();
	const events = [];
	await page.exposeFunction('recordControl', label => events.push(label));
	const dialog = '<button type="button" id="news" aria-controls="panel" aria-expanded="false">News</button><div role="dialog" id="panel" hidden>Today</div>';
	const steps = '<button>01 Describe</button><button>02 Build</button>';
	const load = async (delayed = false) => {
		await page.setContent('<main><button>Menu</button></main>');
		await page.evaluate(({ dialog, steps, delayed }) => {
			document.onclick = e => window.recordControl(e.target.innerText);
			setTimeout(() => document.querySelector('main').insertAdjacentHTML('beforeend', dialog), delayed ? 100 : 0);
			setTimeout(() => document.querySelector('main').insertAdjacentHTML('beforeend', steps), delayed ? 400 : 0);
		}, { dialog, steps, delayed });
	};
	await load(true);
	const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', limit: 3,
		readOnlyPublic: true, reserveDialog: true, loaders: false, reload: () => load(), save: async () => 'shot',
		browser: { engine: 'chromium', interact: work => work() } });
	assert.deepEqual(events.sort(), ['01 Describe', '02 Build', 'Menu', 'News']);
	assert.equal(result.tested, 4);
});

test('public Chromium discovers deferred steps and binds their current nodes after the filmstrip queue', async t => {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const page = await instance.newPage();
	const events = [];
	await page.exposeFunction('recordStep', text => events.push(text));
	const steps = '<button>01 Describe it</button><button>02 Build it</button>';
	const load = async () => {
		await page.setContent('<button>Open details</button><section id="steps"></section>');
		await page.evaluate(html => {
			document.onclick = event => window.recordStep(event.target.innerText);
			setTimeout(() => { document.querySelector('#steps').innerHTML = html; }, 200);
		}, steps);
	};
	await load();
	const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', limit: 3,
		readOnlyPublic: true, loaders: false, reload: load, save: async () => 'shot',
		browser: { engine: 'chromium', interact: work => work(), captureFilmstrip: async (tab, work) => {
			await tab.evaluate(html => { document.querySelector('#steps').innerHTML = html; }, steps);
			return work();
		} } });
	assert.deepEqual(events, ['Open details', '01 Describe it', '02 Build it']);
	assert.equal(result.tested, 3);
	assert.equal(result.timingGap, undefined);
});

test('rotating steps restore their full labels after a delayed render and a list insertion', async t => {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const page = await instance.newPage();
	const peer = await instance.newPage();
	const events = [];
	const steps = '<button>01 Describe it <span>Say what you want in your own words</span></button><button>02 AI builds it</button>';
	const controls = Array.from({ length: 4 }, (_, i) =>
		`<button onclick="this.dataset.hit=1;document.querySelector('#steps').innerHTML='&lt;button&gt;01 Describe it&lt;/button&gt;&lt;button&gt;02 AI builds it A complete build&lt;/button&gt;'">Open ${i}</button>`).join('');
	const restores = new Map([[page, 0], [peer, 0]]);
	const load = async (tab, restore = false) => {
		if (restore) restores.set(tab, restores.get(tab) + 1);
		await tab.setContent(`${controls}<section id="steps">${restore ? '' : steps}</section>
			<script>
				document.addEventListener('click', e => {
					window.recordClick(e.target.closest('button').innerText);
					// A large update forces a clean load before the next control.
					for (let i = 0; i < 25; i++) document.body.append(document.createElement('span'));
				});
				if (${restore}) setTimeout(() => document.querySelector('#steps').innerHTML = ${JSON.stringify('<button>Extra</button>' + steps)}, 180);
			</script>`);
	};
	for (const tab of [page, peer]) {
		await tab.exposeFunction('recordClick', text => events.push(text));
		await load(tab);
	}
	const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', loaders: false, limit: 6,
		browser: { interact: fn => fn() }, save: async () => 'shot', reload: () => load(page, true),
		openPeer: async () => ({ page: peer, reload: () => load(peer, true) }) });
	assert.deepEqual([...restores.values()], [2, 2], 'one restore between each pair of controls in each tab');
	assert.deepEqual(events.sort(), ['01 Describe it Say what you want in your own words', '02 AI builds it', 'Open 0', 'Open 1', 'Open 2', 'Open 3']);
	assert.equal(result.tested, 6);
	assert.equal(result.timingGap, undefined);
});

test('an ambiguous step outside the cap or changed control during pointing is never pressed', async t => {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const page = await instance.newPage();
	const events = [];
	await page.exposeFunction('recordClick', text => events.push(text));
	for (const change of ['duplicate', 'form', 'label', 'state', 'replacement']) {
		const reload = () => page.setContent(`<form id="external"></form><section id="steps">
			<button aria-expanded="false">01 Describe it ${'long description '.repeat(5)}first</button></section>
			<script>document.addEventListener('click', e => { e.preventDefault(); window.recordClick(e.target.innerText); });</script>`);
		await reload();
		const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', loaders: false, limit: 1,
			browser: { interact: fn => fn(), pointAt: async (_, locator) => locator.evaluate((el, mode) => {
				if (mode === 'duplicate') el.after(el.cloneNode(true));
				if (mode === 'form') el.setAttribute('form', 'external');
				if (mode === 'label') el.textContent = el.textContent.replace('first', 'second');
				if (mode === 'state') el.setAttribute('aria-expanded', 'true');
				if (mode === 'replacement') el.replaceWith(el.cloneNode(true));
			}, change) }, save: async () => 'shot', reload });
		assert.deepEqual(events, [], change);
		assert.equal(result.tested, 0, change);
		assert.match(result.timingGap, /before clicking/, change);
	}
});

test('a returned activation without a click on the armed control earns no credit or replay', async t => {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const page = await instance.newPage();
	const reload = () => page.setContent('<button>Open details</button>');
	await reload();
	let attempts = 0;
	const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', loaders: false, limit: 1,
		browser: { interact: fn => fn(), activate: async () => { attempts++; } }, save: async () => 'shot', reload });
	assert.equal(attempts, 1);
	assert.equal(result.tested, 0);
	assert.match(result.timingGap, /no confirmed click outcome/);
	assert.equal(result.candidates.some(c => c.detector === 'motion.dead_control'), false);
});

test('a late public control must recover its full identity before one press and restore live previews', async t => {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const page = await instance.newPage();
	const url = page.url();
	const clicks = [], measuring = [];
	await page.exposeFunction('recordPress', text => clicks.push(text));
	const button = '<button id="second" onclick="window.recordPress(this.innerText);this.dataset.hit=1">02 Details</button>';
	await page.setContent('<button onclick="document.querySelector(\'#second\').remove()">Open steps</button>' + button);
	const result = await testInteractions(page, { url, viewport: 'desktop', limit: 2, readOnlyPublic: true, loaders: false,
		browser: { interact: fn => fn(), setMeasuring: (tab, on) => { assert.equal(tab, page); measuring.push(on); } },
		save: async () => 'shot', reload: async () => {
			await page.setContent('<button id="second">02 Different</button>');
			await page.evaluate(html => { setTimeout(() => document.body.innerHTML = html, 1750); }, button);
		} });
	assert.deepEqual(clicks, ['02 Details']);
	assert.equal(result.tested, 2);
	assert.deepEqual(measuring, [true, false]);
});

test('a late fade is recorded and a panel that stays translucent remains a finding', async t => {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	for (const finishes of [true, false]) {
		const page = await instance.newPage();
		await page.setContent('<button id="open">Show panel</button><div id="panel" hidden style="opacity:.55">Visible panel with content</div>');
		await page.evaluate(finish => {
			document.querySelector('button').onclick = () => {
				const panel = document.querySelector('#panel');
				panel.hidden = false;
				if (finish) setTimeout(() => { panel.style.opacity = '1'; }, 1610);
			};
		}, finishes);
		const result = await testInteractions(page, { url: page.url(), viewport: 'desktop', loaders: false,
			browser: { interact: fn => fn() }, save: async () => 'shot', reload: async () => {} });
		assert.equal(result.candidates.some(item => item.detector === 'motion.animation_unfinished'), !finishes);
		await page.close();
	}
});
