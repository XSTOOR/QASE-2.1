import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { pageToolsFixture } from '../../scripts/fixtures/qa-page-tools.mjs';
import { createQaBrowser, VIEWPORTS } from './browser.js';
import { clearBlockingDialogs } from './overlays.js';
import { testForms } from './detectors/forms.js';

const env = { NODE_ENV: 'test', QASE_AGENT_CURSOR: 'false', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

async function setup(t, engine, onScreenMismatch) {
	const events = [];
	const server = createServer(pageToolsFixture(event => events.push(event)));
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const targetUrl = 'http://127.0.0.1:' + server.address().port + '/about-first';
	const browser = await createQaBrowser({ session: { engine, targetUrl }, env, onScreenMismatch });
	t.after(() => browser.close());
	assert.equal(browser.engine, engine);
	return { browser, targetUrl, events };
}

for (const engine of ['chromium', 'firefox', 'webkit']) {
	test(engine + ' exposes the selected screen and uses its input type for dialogs and links', { timeout: 60000 }, async t => {
		const { browser, targetUrl, events } = await setup(t, engine);
		for (const profile of [VIEWPORTS.desktop, VIEWPORTS.mobile]) {
			const { page, log } = await browser.openPage(profile);
			await page.goto(targetUrl);
			await page.evaluate(() => {
				window.presses = [];
				document.addEventListener('pointerdown', event => window.presses.push(event.pointerType), true);
			});
			const touch = browser.isTouchPage(page);
			assert.equal(touch, profile.hasTouch);
			assert.equal(await clearBlockingDialogs(page, { touch }), undefined);
			// An overflowing document can expand mobile innerWidth. Device media
			// queries and the root layout viewport must still use the chosen size.
			const facts = await page.evaluate(() => ({
				screen: [screen.width, screen.height],
				layout: [document.documentElement.clientWidth, document.documentElement.clientHeight],
				scale: devicePixelRatio, smallScreen: matchMedia('(max-device-width: 600px)').matches,
				presses: window.presses
			}));
			const size = [profile.viewport.width, profile.viewport.height];
			assert.deepEqual(facts, { screen: size, layout: size, scale: profile.deviceScaleFactor,
				smallScreen: size[0] <= 600, presses: [touch ? 'touch' : 'mouse'] });
			const label = touch ? 'Contact us' : 'About us';
			const link = page.getByRole('link', { name: label, exact: true });
			await Promise.all([
				page.waitForURL('**/about'),
				browser.interact(() => browser.activate(link, { timeout: 5000 }))
			]);
			await browser.settle(page, { quietMs: 300 });
			await browser.goto(page, page.url(), log, { quietMs: 300 });
			await page.close();
		}
		assert.deepEqual(events.filter(event => event.startsWith('GET /clicked/')), ['GET /clicked/1', 'GET /clicked/2']);
	});
}

test('an altered screen size is reported once without replacing the actual viewport', { timeout: 30000 }, async t => {
	const differences = [];
	const { browser, targetUrl } = await setup(t, 'chromium', event => differences.push(event));
	for (const profile of [VIEWPORTS.desktop, VIEWPORTS.mobile]) {
		const { page, log } = await browser.openPage(profile);
		if (profile.hasTouch) await page.addInitScript(() => {
			Object.defineProperties(window.screen, { width: { value: 1680 }, height: { value: 1050 } });
		});
		await browser.goto(page, targetUrl, log, { quietMs: 200 });
		await browser.goto(page, targetUrl, log, { quietMs: 200 });
		assert.deepEqual(page.viewportSize(), profile.viewport);
		await page.close();
	}
	assert.deepEqual(differences, [{ viewport: VIEWPORTS.mobile.viewport, screen: { width: 1680, height: 1050 } }]);
});

test('form validation uses taps on touch profiles and never submits a corrected address', { timeout: 30000 }, async t => {
	const { browser, targetUrl, events } = await setup(t, 'chromium');
	const { page } = await browser.openPage(VIEWPORTS.mobile);
	const presses = [];
	let loads = 0;
	await page.exposeFunction('recordPress', type => presses.push(type));
	const reload = async () => {
		loads++;
		await page.goto(targetUrl);
		assert.equal(await clearBlockingDialogs(page, { touch: browser.isTouchPage(page) }), undefined);
		await page.evaluate(() => document.querySelector('form button').addEventListener('pointerdown', e => window.recordPress(e.pointerType)));
	};
	await reload();
	const result = await testForms(page, { url: targetUrl, viewport: 'mobile', browser, reload,
		blocked: () => browser.blocked().write_blocked ?? 0, save: async () => undefined });
	assert.equal(result.inconclusive, undefined);
	assert.deepEqual(result.candidates, []);
	assert.deepEqual(presses, ['touch', 'touch']);
	assert.equal(events.filter(e => e.startsWith('GET /event/corrected/')).length, 1);
	assert.ok(!events.some(e => e.startsWith('POST ')));
	assert.equal(loads, 2, 'initial form and clean malformed-email form only');
});

test('two forms restore the original document between checks and stop after the last one', { timeout: 30000 }, async t => {
	const { browser, targetUrl } = await setup(t, 'chromium');
	const { page } = await browser.openPage(VIEWPORTS.desktop);
	const attempts = [];
	let loads = 0;
	await page.exposeFunction('recordInvalid', name => attempts.push(name));
	const reload = async () => {
		loads++;
		await page.setContent(`
			<form><input required name="first" oninvalid="recordInvalid(this.name); document.forms[1].remove()"><button>First</button></form>
			<form><input required name="second" oninvalid="recordInvalid(this.name)"><button>Second</button></form>`);
	};
	await reload();
	const result = await testForms(page, { url: targetUrl, viewport: 'desktop', browser, reload,
		blocked: () => browser.blocked().write_blocked ?? 0, save: async () => undefined });
	assert.deepEqual(attempts, ['first', 'second']);
	assert.equal(result.tested, 2);
	assert.equal(result.inconclusive, undefined);
	assert.equal(loads, 2);
});
