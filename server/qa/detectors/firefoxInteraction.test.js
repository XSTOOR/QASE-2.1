import test from 'node:test';
import assert from 'node:assert/strict';
import { firefox } from 'playwright';
import { testForms } from './forms.js';
import { testInteractions } from './interactions.js';
import { createQaBrowser, VIEWPORTS } from '../browser.js';

const url = 'https://fixture.test/';
const save = async () => 'fixture';
const browser = { engine: 'firefox', interact: work => work() };

test('empty forms use only the visible submitter owned by this form', async t => {
	const b = await firefox.launch();
	t.after(() => b.close());
	const page = await b.newPage();
	const clicks = [];
	await page.exposeFunction('clicked', id => clicks.push(id));
	for (const mode of ['visible', 'disabled', 'ambiguous', 'override']) {
		const reload = () => page.setContent(`<form id="target"><input required aria-label="Phone">
			<button hidden>hidden</button><button form="alien">wrong owner</button></form>
			<form id="alien"></form><button id="ok" type="submit" form="target"
			${mode === 'disabled' ? 'disabled' : mode === 'override' ? 'formaction="/other"' : ''}>Validate</button>
			${mode === 'ambiguous' ? '<button form="target">Second</button>' : ''}
			<script>document.onclick = e => clicked(e.target.id); document.onsubmit = e => e.preventDefault()</script>`);
		await reload();
		const result = await testForms(page, { url, viewport: 'desktop', browser, save, reload, blocked: () => 0 });
		assert.deepEqual(clicks.splice(0), mode === 'visible' ? ['ok'] : [], mode);
		if (mode === 'visible') assert.equal(result.requiredChecks[0].status, 'passed');
		else assert.match(result.inconclusive, /activate/);
	}
});

test('a filter animation recheck requires the original cards and an actual local response', async t => {
	const b = await firefox.launch();
	t.after(() => b.close());
	const page = await b.newPage();
	let clicks = 0;
	await page.exposeFunction('clicked', () => ++clicks);
	let altered;
	await page.route('**/*', r => r.fulfill({ contentType: 'text/html', body: `
		<style>button {transition:opacity 850ms linear}button[aria-pressed=true] {opacity:0.6}</style>
		<div role="group" aria-label="Filter articles">
			<button type="button" data-cat="tips" aria-pressed="false">Tips</button>
			<button type="button" data-cat="all" aria-pressed="true">All</button>
		</div>
		<div><a data-cat="tips" href="/${altered ? 'other' : 'tips'}">Guide</a><a data-cat="all" href="/all">Index</a></div>
		<script>
		document.querySelector('button').onclick = function() {
			clicked();
			this.setAttribute('aria-pressed','true');
			this.nextElementSibling.setAttribute('aria-pressed','false');
			document.querySelector('a').nextElementSibling.hidden = true;
			setTimeout(()=>{const end = performance.now()+300; while(performance.now()<end){}},200);
		};
		</script>` }));
	for (const changed of [false, true]) {
		clicks = 0;
		altered = false;
		await page.goto(url);
		const result = await testInteractions(page, { url, viewport: 'desktop', loaders: false, limit: 1, save,
			browser: { ...browser, blocked: () => ({ write_blocked: clicks, blockedPixelPosts: clicks }) },
			reload: async () => { altered = changed; await page.goto(url); }, readOnlyPublic: true });
		assert.equal(result.tested, 1);
		assert.equal(clicks, changed ? 1 : 2);
		if (changed) assert.ok(result.timingGap);
		else assert.match(result.timings.join(' '), /repeat without screenshots/);
	}
});

test('isolated Firefox interaction tabs preserve viewport, real input and shutdown', async t => {
	const session = { targetUrl: url, engine: 'firefox' };
	const qa = await createQaBrowser({ session, limitPageLoads: () => true });
	t.after(() => qa.close());
	const { page } = await qa.openPage(VIEWPORTS.desktop, { isolated: true, interaction: true });
	assert.deepEqual(page.viewportSize(), VIEWPORTS.desktop.viewport);
	assert.equal(page.context().browser().browserType().name(), 'firefox');
	await page.setContent('<button onclick="this.textContent=1">Open</button>');
	await qa.interact(() => qa.activate(page.locator('button'), { timeout: 4000 }, page));
	assert.equal(await page.locator('button').textContent(), '1');
	const host = page.context().browser();
	await qa.close();
	assert.equal(host.isConnected(), false);
});
