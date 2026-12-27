import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { testInteractions } from './interactions.js';

async function setup(t, render, { mixed = false, readOnlyPublic = true, touch = false } = {}) {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await browser.newPage({ hasTouch: touch, isMobile: touch });
	const actions = [];
	let loads = 0;
	await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: render(++loads) }));
	const seen = new Set();
	const run = async (path = '/') => {
		const url = 'https://fixture.test' + path;
		const reload = () => page.goto(url);
		await reload();
		return testInteractions(page, { url, viewport: touch ? 'mobile' : 'desktop', readOnlyPublic, seen, touch,
			browser: { interact: fn => fn(), activate: async locator => {
				actions.push(await locator.innerText());
				if (touch) await locator.tap(); else await locator.click();
			}, blocked: () => ({ write_blocked: actions.length * (mixed ? 2 : 1), blockedAnalyticsPosts: actions.length }) },
			save: async () => 'shot', reload, loaders: false, limit: 1 });
	};
	return { run, actions };
}

for (const mode of ['visible', 'unrelated', 'hidden', 'mixed', 'private']) test('brief copy acknowledgement: ' + mode, async t => {
	const { run, actions } = await setup(t, () => `<button type="button" id="copy">Copy</button><span id="other"></span>
		<script>copy.onclick = () => {
			const dest = ${mode === 'unrelated' ? 'other' : 'copy'};
			if (${mode === 'hidden'}) dest.style.visibility='hidden';
			dest.textContent='Copied';
			setTimeout(()=>{dest.textContent='Copy'; dest.style.visibility='visible'},450);
		}</script>`, { mixed: mode === 'mixed', readOnlyPublic: mode !== 'private' });
	const r = await run();
	assert.deepEqual(actions, ['Copy']);
	if (mode === 'visible') {
		assert.equal(r.timingGap, undefined);
		assert.match(r.timings.join(' '), /Copied.*clipboard.*unverified/i);
		assert.equal(r.filmstrips.length, 1);
	} else assert.ok(r.timingGap);
});

for (const mode of ['applied', 'attribute only', 'paint only', 'wrong control', 'mixed', 'private']) test('theme toggle: ' + mode, async t => {
	const { run, actions } = await setup(t, () => `<body data-theme="dark" style="color:white;background:black">
		<button type="button" id="toggle" aria-label="${mode === 'wrong control' ? 'Details' : 'Toggle color theme'}">Switch</button>
		<script>toggle.onclick = () => {
			if (${mode !== 'paint only'}) document.body.dataset.theme='light';
			if (${mode !== 'attribute only'}) document.body.style='color:black;background:white';
		}</script>`, { mixed: mode === 'mixed', readOnlyPublic: mode !== 'private' });
	const r = await run();
	assert.equal(actions.length, 1);
	if (mode === 'applied') {
		assert.equal(r.timingGap, undefined);
		assert.match(r.timings.join(' '), /dark to light/);
	} else assert.ok(r.timingGap);
});

test('a type-less standalone public theme control is verified on each route, including an initially unmarked theme', async t => {
	const { run, actions } = await setup(t, () => `<body style="color:white;background:black">
		<button id="toggle" aria-label="Toggle theme">Switch</button>
		<script>toggle.onclick = () => {document.documentElement.classList.add('light');document.body.style='color:black;background:white';};</script>`);
	for (const route of ['/legal/terms', '/legal/privacy']) {
		const result = await run(route);
		assert.equal(result.tested, 1);
		assert.equal(result.timingGap, undefined);
		assert.match(result.timings.join(' '), /default to light/);
	}
	assert.equal(actions.length, 2);
});

function dialog({ slow = false, label = 'Details', form = false } = {}) {
	return `<meta name="viewport" content="width=device-width"><style>
		@keyframes opening {from{opacity:.1}to{opacity:1}} #panel { animation:opening 700ms linear }
		</style>${form ? '<form>' : ''}<button type="button" id="show" aria-controls="panel" aria-expanded="false">Open details</button>${form ? '</form>' : ''}
		<div id="panel" role="dialog" aria-label="${label}" hidden>Details of the event</div>
		<script>show.onclick=()=>{show.setAttribute('aria-expanded','true');panel.hidden=false;
		if (${slow}) setTimeout(()=>{const end=performance.now()+280;while(performance.now()<end){}},180)}</script>`;
}

test('a delayed public dialog is matched after reload before a single timing recheck', async t => {
	const { run, actions } = await setup(t, n => dialog({ slow: n === 1 }) + (n === 1 ? '' :
		'<script>const original=show;original.remove();setTimeout(()=>document.body.prepend(original),480)</script>'));
	const r = await run();
	assert.equal(actions.length, 2);
	assert.equal(r.tested, 1);
	assert.equal(r.timingGap, undefined);
	assert.match(r.timings.join(' '), /repeat without screenshots/);
});

test('a late dialog panel must be ready with its original button before the timing recheck', async t => {
	const { run, actions } = await setup(t, n => dialog({ slow: n === 1 }) + (n === 1 ? '' :
		'<script>const original=panel;original.remove();setTimeout(()=>document.body.append(original),1850)</script>'));
	const r = await run();
	assert.equal(actions.length, 2);
	assert.equal(r.tested, 1);
	assert.equal(r.timingGap, undefined);
	assert.match(r.timings.join(' '), /repeat without screenshots/);
});

for (const mode of ['once', 'twice', 'different dialog', 'form', 'mixed']) test('public dialog timing with telemetry: ' + mode, async t => {
	const { run, actions } = await setup(t, n => dialog({ slow: n === 1 || mode === 'twice',
		label: n > 1 && mode === 'different dialog' ? 'New dialog' : 'Details', form: mode === 'form' }),
		{ touch: true, mixed: mode === 'mixed' });
	const r = await run();
	const eligible = ['once','twice'].includes(mode);
	assert.equal(actions.length, eligible ? 2 : 1);
	assert.equal(r.tested, 1);
	assert.equal(r.candidates.some(c => c.detector === 'motion.janky_animation'), mode === 'twice');
	if (eligible) {
		assert.equal(r.timingGap, undefined);
		assert.match(r.timings.join(' '), /repeat without screenshots/);
	} else assert.ok(r.timingGap);
});

for (const mode of ['menu', 'other links', 'other panel']) test('mobile navigation panel timing: ' + mode, async t => {
	const { run, actions } = await setup(t, n => dialog({ slow: n === 1 })
		.replace('role="dialog" aria-label="Details" hidden>Details of the event',
			'style="display:none"><a href="/start">Start</a><a href="/' + (mode === 'other links' && n > 1 ? 'new' : 'more') + '">More</a>')
		.replace('panel.hidden=false', 'panel.style.display="block"')
		.replace('Open details', mode === 'other panel' ? 'Show' : 'Menu'), { touch: true });
	const r = await run();
	assert.equal(actions.length, mode === 'menu' ? 2 : 1);
	if (mode === 'menu') assert.match(r.timings.join(' '), /repeat without screenshots/);
	else assert.ok(r.timingGap);
});

test('public tabs agree on a late disclosure before partitioning the first clicks', async t => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await browser.newPage();
	const peer = await browser.newPage();
	const buttons = Array.from({ length: 6 }, (_, i) => '<button id="b' + i + '">Option ' + i + '</button>').join('');
	const late = '<button id="news" aria-expanded="false" aria-controls="panel" type="button" onclick="this.setAttribute(\'aria-expanded\',\'true\');panel.hidden=false">News</button><div role="dialog" aria-label="News" hidden id="panel">Recent</div>';
	const reload = p => p.setContent(buttons + late);
	await page.setContent(buttons);
	await reload(peer);
	const actions = [];
	const r = await testInteractions(page, { url: page.url(), viewport: 'desktop', readOnlyPublic: true, limit: 7, loaders: false,
		browser: { interact: fn => fn(), activate: async locator => { actions.push(await locator.innerText()); await locator.click(); } },
		reload: () => reload(page), save: async () => 'shot',
		openPeer: async () => {
			await page.evaluate(html => document.body.insertAdjacentHTML('beforeend', html), late);
			return { page: peer, reload: () => reload(peer) };
		} });
	assert.equal(r.tested, 7);
	assert.deepEqual(actions.sort(), ['News', 'Option 0', 'Option 1', 'Option 2', 'Option 3', 'Option 4', 'Option 5']);
});

for (const mixed of [false, true]) test('theme toggle runs once per public route, mixed blocked requests: ' + mixed, async t => {
	const { run, actions } = await setup(t, () => `<body data-theme="dark" style="color:white;background:black">
		<button type="button" id="toggle" aria-label="Toggle color theme">Switch</button>
		<script>toggle.onclick = () => {document.body.dataset.theme='light';document.body.style='color:black;background:white'};</script>`, { mixed });
	const first = await run('/');
	assert.equal(first.tested, 1);
	assert.equal(Boolean(first.timingGap), mixed);
	assert.equal((await run('/about/')).tested, 1);
	assert.equal((await run('/about/')).tested, 0);
	assert.deepEqual(actions, ['Switch', 'Switch']);
});

test('a proven shared dialog remains in scope on another page without replacing new controls', async t => {
	const { run, actions } = await setup(t, n => dialog() + (n === 2 ? '<button type="button">Other</button>' : ''));
	await run('/');
	await run('/next/');
	const other = await run('/another/');
	assert.equal(other.tested, 1);
	assert.deepEqual(actions, ['Open details','Other','Open details']);
});

for (const mode of ['refreshed', 'unchanged', 'wrong', 'unrelated']) test('active filter list: ' + mode, async t => {
	const { run } = await setup(t, () => `<div role="group" aria-label="Filter articles">
		<button id="all" type="button" aria-pressed="true" data-cat="All">All</button>
		<button type="button" aria-pressed="false" data-cat="News">News</button>
		<button type="button" aria-pressed="false" data-cat="Arts">Arts</button></div>
		<div><a data-cat="Arts" href="/art">Art</a><a data-cat="News" href="/news" id="news">Latest</a></div>
		<div id="other">Other</div>
		<script>all.onclick=()=>{if (${mode === 'unchanged'}) return;
			if (${mode === 'unrelated'}) {other.hidden=true;return}
			news.hidden=true; if (${mode !== 'wrong'}) news.hidden=false;}</script>`);
	const r = await run();
	if (mode === 'refreshed') {
		assert.equal(r.timingGap, undefined);
		assert.match(r.timings.join(' '), /2 of 2/);
	} else assert.ok(r.timingGap);
});

for (const mode of ['restart', 'timer', 'hidden', 'mixed', 'sibling']) test('reselected step progress: ' + mode, async t => {
	const { run, actions } = await setup(t, () => `
		<style>@keyframes progress { from { transform: scaleX(0) } to { transform: scaleX(1) } }
		.bar { display:block; height: 3px; background: blue; animation: progress 6s linear both; }</style>
		<section id="steps">
			<button id="first"><span class="bar"></span>01 Show details</button>
			<button id="second"><span class="bar"></span>02 Build</button>
		</section>
		<script>
			first.onclick = () => {
				const target = ${mode === 'sibling' ? 'second' : 'first'};
				const refresh = () => {
					const replacement = target.cloneNode(true);
					if (${mode === 'hidden'}) replacement.firstElementChild.style.visibility = 'hidden';
					target.replaceWith(replacement);
				};
				if (${mode === 'timer'}) setTimeout(refresh, 100); else refresh();
			};
		</script>`, { mixed: mode === 'mixed' });
	const result = await run();
	assert.deepEqual(actions, ['01 Show details']);
	if (mode === 'restart') {
		assert.equal(result.timingGap, undefined);
		assert.match(result.timings.join(' '), /progress animation restarted/);
	} else assert.ok(result.timingGap);
});

for (const mode of ['clicked', 'sibling', 'rotation', 'hidden', 'mixed']) test('inline step description: ' + mode, async t => {
	const { run, actions } = await setup(t, () => `<section id="steps">
		<button type="button" id="first">01 Describe it</button><button type="button" id="second">02 Review</button>
		</section><script>
		first.onclick = () => {
			const button = ${mode === 'sibling' ? 'second' : 'first'};
			const change = () => {
				button.innerHTML += '<span style="display:${mode === 'hidden' ? 'none' : 'block'}">Say what you need</span>';
			};
			if (${mode === 'rotation'}) setTimeout(change, 500); else change();
		};
		</script>`, { mixed: mode === 'mixed' });
	const result = await run();
	assert.deepEqual(actions, ['01 Describe it']);
	if (mode === 'clicked') {
		assert.equal(result.timingGap, undefined);
		assert.match(result.timings.join(' '), /expanded its visible description/);
	} else assert.ok(result.timingGap);
});
