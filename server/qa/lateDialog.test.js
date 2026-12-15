import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { discoverViews } from './uiCrawl.js';
import { testInteractions } from './detectors/interactions.js';

const url = 'https://fixture.test/about/';
async function fixture(t, mode = 'late') {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const events = [];
	const page = await instance.newPage();
	await page.exposeFunction('recordPress', label => events.push(label));
	await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `
		<h1>About</h1><form id="account"></form>
		<script>
			const mode = ${JSON.stringify(mode)};
			if (mode !== 'absent') setTimeout(() => {
				document.body.insertAdjacentHTML('beforeend',
					'<div id="info" hidden role="dialog" aria-label="Help">Support is available</div>' +
					'<button type="button" id="help" aria-expanded="false" aria-controls="info">Team online</button>');
				const pill = document.getElementById('help');
				const panel = document.getElementById('info');
				if (mode === 'submit') {
					pill.type = 'submit';
					pill.setAttribute('form', 'account');
				}
				pill.onclick = e => {
					e.preventDefault();
					window.recordPress('open');
					panel.hidden = false;
					pill.setAttribute('aria-expanded', 'true');
				};
				document.onkeydown = e => {
					if (e.key === 'Escape') {
						panel.hidden = true;
						pill.setAttribute('aria-expanded', 'false');
					}
				};
			}, mode === 'ready' ? 0 : 400);
		</script>` }));
	await page.goto(url);
	if (mode === 'ready') await page.waitForSelector('#help');
	const browser = { interact: fn => fn(), settle: async () => {} };
	const walk = (opts = {}) => discoverViews({
		browser, starts: [url], open: async () => ({ page }), inScope: u => u === url,
		readOnlyPublic: true, deadline: Date.now() + 6500, ...opts
	});
	const exercise = (opts = {}) => testInteractions(page, {
		url, viewport: 'desktop', loaders: false, readOnlyPublic: true, browser, deadline: Date.now() + 6500,
		reload: () => page.goto(url), save: async () => 'proof', ...opts
	});
	return { walk, exercise, events, page, browser };
}

test('public UI discovery observes a late dialog and records its actual click once', async t => {
	const { walk, events } = await fixture(t);
	const stats = {};
	const views = await walk({ stats, maxControls: 1 });
	assert.deepEqual(events, ['open']);
	assert.equal(stats.clicks, 1);
	assert.deepEqual(views.map(v => [v.kind, v.label]), [['dialog', 'Team online']]);
});

test('dismissing a dialog does not discover a rotating background panel or enter a live call', async t => {
	const { walk, events, page } = await fixture(t, 'ready');
	await page.evaluate(() => {
		const dialog = document.querySelector('#info');
		dialog.innerHTML = '<button>Close</button><button>Join the Live Room</button>';
		dialog.querySelector('button').onclick = () => {
			dialog.hidden = true;
			document.querySelector('h1').textContent = 'Rotating background headline';
			window.recordPress('close');
		};
		dialog.lastChild.onclick = () => window.recordPress('join');
	});
	const stats = {};
	const views = await walk({ stats });
	assert.deepEqual(events, ['open','close']);
	assert.equal(stats.dialogCloses, 1);
	assert.deepEqual(views.map(v => v.kind), ['dialog']);
});

test('a late public disclosure gets an interaction and frames instead of a premature empty inventory', async t => {
	const { exercise, events } = await fixture(t);
	const result = await exercise();
	assert.equal(result.tested, 1);
	assert.deepEqual(events, ['open']);
	assert.equal(result.filmstrips.length, 1);
	assert.equal(result.timingGap, undefined);
});

test('a delayed dialog can use a spare slot without dropping the original button', async t => {
	const { page, exercise, events } = await fixture(t);
	await page.evaluate(() => {
		document.body.insertAdjacentHTML('beforeend', '<button type="button" id="details">Show details</button>');
		document.querySelector('#details').onclick = () => window.recordPress('details');
	});
	const result = await exercise({ limit: 2, deadline: Date.now() + 7500, reload: async () => {} });
	assert.deepEqual(events.sort(), ['details', 'open']);
	assert.equal(result.tested, 2);
});

test('discovery does not press a delayed button that became a submit control during pointing', async t => {
	const { walk, events, browser } = await fixture(t);
	let changed = false;
	browser.pointAt = async (_, control) => {
		await control.evaluate(button => {
			button.type = 'submit';
			button.setAttribute('form', 'account');
		});
		changed = true;
	};
	const stats = {};
	const views = await walk({ stats });
	assert.ok(changed);
	assert.deepEqual(events, []);
	assert.equal(stats.clicks, 0);
	assert.deepEqual(views, []);
});

test('an expired interaction budget never authorizes a delayed click', async t => {
	const { exercise, walk, events } = await fixture(t);
	assert.equal((await exercise({ deadline: Date.now() - 1 })).tested, 0);
	assert.deepEqual(await walk({ deadline: Date.now() - 1 }), []);
	assert.deepEqual(events, []);
});

test('an unavailable dialog earns no discovery click, interaction or evidence', async t => {
	const { walk, exercise, events } = await fixture(t, 'absent');
	const result = await exercise();
	assert.equal(result.tested, 0);
	assert.deepEqual(result.filmstrips, []);
	assert.deepEqual(await walk(), []);
	assert.deepEqual(events, []);
});

test('a form-associated button is never treated as a public dialog opener', async t => {
	const { walk, exercise, events } = await fixture(t, 'submit');
	assert.equal((await exercise()).tested, 0);
	assert.deepEqual(await walk(), []);
	assert.deepEqual(events, []);
});
