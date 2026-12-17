import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, firefox } from 'playwright';
import { navigationAdapter, finishNavigation } from './navigationTool.js';

async function fixture(t, mode) {
	const instance = await (mode === 'delayed heading' ? firefox : chromium).launch();
	t.after(() => instance.close());
	const origin = 'https://fixture.test';
	const sourceUrl = origin + '/';
	const dest = origin + '/solutions/';
	const session = { id: 'arrival', mode: 'qa', selectedTests: ['navigation'] };
	const selection = { runId: session.id, checkId: 'navigation:/', sourceUrl, section: 'header' };
	const check = { id: selection.checkId, page: sourceUrl, state: 'inconclusive', unit: 'navigation', navigation: selection };
	const controller = new AbortController();
	const clicks = [], arrivals = [], shots = [], jobs = [];
	let expired = false;
	const openPage = async () => {
		const page = await instance.newPage();
		await page.route('**/*', async route => {
			const url = route.request().url();
			const html = body => route.fulfill({ contentType: 'text/html', body });
			if (url === sourceUrl) return html('<header><a href="/home/">Home</a><a href="/solutions/">Solutions</a></header>'
				+ '<main><a href="/a/">A</a><a href="/b/">B</a><a href="/c/">C</a></main>');
			if (url === dest) {
				arrivals.push(url);
				await delay(1150);
				if (page.isClosed()) return;
				if (mode === 'delayed heading') return html('<title>Solutions</title><h1 hidden>Solutions</h1><script>setTimeout(()=>document.querySelector("h1").hidden=false,1600)</script>');
				if (mode === 'failed request') return route.abort('connectionreset');
				if (mode === '404') return route.fulfill({ status: 404, contentType: 'text/html', body: '<title>Solutions</title><h1>Solutions</h1>' });
				if (mode === 'redirect') return route.fulfill({ status: 302, headers: { location: origin + '/other/' } });
			}
			return html(url.endsWith('/home/') ? '<title>Home</title><h1>Home</h1>' : '<title>Solutions</title><h1>Solutions</h1>');
		});
		return { page };
	};
	const browser = {
		engine: mode === 'delayed heading' ? 'firefox' : 'chromium',
		settle: page => page.waitForLoadState('load'),
		openPage, goto: (page, url) => page.goto(url), inScope: url => new URL(url).origin === origin,
		interact: fn => fn(),
		activate: async link => {
			const href = await link.getAttribute('href');
			clicks.push(href);
			if (href === '/home/') return link.click();
			try { await link.click({ timeout: 650 }); }
			catch (error) {
				expired = error.name === 'TimeoutError';
				if (mode === 'abort') setTimeout(() => controller.abort(), 80);
				if (mode === 'stale') setTimeout(() => { session.id = 'another'; }, 80);
				throw error;
			}
		}
	};
	const navigate = navigationAdapter({ browser, request: {}, isSignInPage: async () => mode === 'login' && expired,
		save: async (bytes, label, meta) => { assert.ok(bytes?.length); shots.push(meta.controlIndex); return 'shot-' + meta.controlIndex; },
		deferNavigation: job => jobs.push({ ...job, check }) });
	const { page } = await openPage();
	await page.goto(sourceUrl);
	await navigate(selection, { page, deadline: Date.now() + 10000, signal: controller.signal });
	await page.close();
	assert.equal(jobs[0].pending[0].href, dest);
	const options = { jobs, session, browser, signal: controller.signal, parallel: 1, deadline: Date.now() + 10000,
		takeMore: () => clicks.length < 2, update: (_, snapshot) => { check.navigation = snapshot; } };
	await finishNavigation(options);
	assert.ok(expired, 'the document must still be pending when the click times out');
	assert.deepEqual(clicks, ['/home/', '/solutions/']);
	assert.deepEqual(arrivals, [dest]);
	assert.equal(jobs[0].pending.length, 3);
	assert.ok(!jobs[0].pending.some(link => link.href === dest));
	return { outcome: check.navigation.controls?.[1], shots };
}

test('a widget inserted after inventory rebinds only a unique unchanged link before dispatch', async t => {
	const instance = await chromium.launch();
	t.after(() => instance.close());
	const sourceUrl = 'https://fixture.test/';
	for (const mode of ['shift', 'duplicate', 'different destination']) {
		const page = await instance.newPage();
		await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
			body: route.request().url() === sourceUrl ? '<header><a href="/solutions">Solutions</a></header>' : '<title>Solutions</title><h1>Solutions</h1>' }));
		await page.goto(sourceUrl);
		let clicks = 0;
		const browser = { inScope: () => true, interact: fn => fn(), settle: async () => {},
			activate: async link => { clicks++; assert.equal(await link.getAttribute('href'), '/solutions'); await link.click(); } };
		const nav = navigationAdapter({ browser, request: {}, save: async () => 'shot', isSignInPage: async () => false,
			dialogProof: async p => { await p.evaluate(mode => {
				const header = document.querySelector('header');
				if (header.querySelector('a[href="/promo"]')) return;
				if (mode === 'duplicate') header.append(header.firstChild.cloneNode(true));
				if (mode === 'different destination') header.firstChild.href = '/other';
				header.insertAdjacentHTML('afterbegin', '<a href="/promo">Promo</a>');
			}, mode); } });
		const outcome = await nav({ runId: 'late', checkId: 'navigation:/', sourceUrl, section: 'header' },
			{ page, deadline: Date.now() + 5000, signal: new AbortController().signal });
		assert.equal(clicks, mode === 'shift' ? 1 : 0);
		assert.equal(outcome.verdict, clicks ? 'passed' : 'inconclusive');
		if (clicks) assert.equal(outcome.controls[0].currentIndex, 1);
		await page.close();
	}
});

test('Firefox counts only new destinations and retries capture without another press', async t => {
	const instance = await firefox.launch();
	t.after(() => instance.close());
	const page = await instance.newPage();
	const sourceUrl = 'https://fixture.test/';
	const selection = { runId: 'fixture', checkId: 'navigation:/', sourceUrl, section: 'header' };
	let presses = 0, captures = 0, allowSave = true;
	await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: route.request().url() === sourceUrl
		? '<header><a href="/next/">Next</a></header><h1>Start</h1>'
		: '<title>Next</title><h1>Next</h1>' }));
	const original = page.screenshot.bind(page);
	page.screenshot = options => ++captures === 1 ? Promise.reject(Error('timeout')) : original(options);
	const navigate = navigationAdapter({ parallelLinks: true, deferNavigation() {}, request: {},
		isSignInPage: async () => false, save: async bytes => bytes && allowSave ? 'receipt' : undefined,
		browser: { engine: 'firefox', inScope: () => true, interact: fn => fn(), settle: async () => {},
			activate: async link => { presses++; await link.click(); } } });
	const run = () => navigate(selection, { page, deadline: Date.now() + 30000, signal: new AbortController().signal });
	await page.goto(sourceUrl);
	await page.locator('a').evaluate(a => a.onclick = e => e.preventDefault());
	const stayed = await run();
	assert.equal(stayed.verdict, 'inconclusive');
	assert.equal(stayed.controls[0].actual, undefined);
	assert.equal(captures, 0);
	await page.goto(sourceUrl);
	const arrived = await run();
	assert.equal(arrived.verdict, 'passed');
	assert.equal(arrived.artifactId, 'receipt');
	assert.equal(captures, 2);
	assert.equal(presses, 2);
	await page.goto(sourceUrl);
	allowSave = false;
	const missing = await run();
	assert.equal(missing.verdict, 'inconclusive');
	assert.match(missing.reason, /screenshot/);
	assert.equal(presses, 3);
});

test('a late main document after click timeout keeps its own status, heading and evidence with one press', async t => {
	const { outcome, shots } = await fixture(t, 'late');
	assert.equal(outcome.verdict, 'passed');
	assert.equal(outcome.actual, '/solutions/');
	assert.equal(outcome.status, 200);
	assert.equal(outcome.heading, 'Solutions');
	assert.equal(outcome.artifactId, 'shot-1');
	assert.deepEqual(shots, [0, 1]);
});

test('Firefox waits for a delayed visible heading without another activation', async t => {
	const { outcome, shots } = await fixture(t, 'delayed heading');
	assert.equal(outcome.verdict, 'passed', JSON.stringify(outcome));
	assert.equal(outcome.heading, 'Solutions');
	assert.deepEqual(shots, [0, 1]);
});

test('a matching heading on a late 404 preserves the observed HTTP status without earning a pass', async t => {
	const { outcome, shots } = await fixture(t, '404');
	assert.equal(outcome.verdict, 'inconclusive');
	assert.equal(outcome.actual, '/solutions/');
	assert.equal(outcome.status, 404);
	assert.deepEqual(shots, [0, 1]);
});

for (const mode of ['redirect', 'login', 'abort', 'stale', 'failed request']) {
	test('a late document cannot earn credit after ' + mode, async t => {
		const { outcome, shots } = await fixture(t, mode);
		if (mode === 'abort' || mode === 'stale') assert.equal(outcome, undefined);
		else assert.equal(outcome.verdict, 'inconclusive');
		assert.deepEqual(shots, [0]);
	});
}

test('Firefox can use a fresh public destination as the next source only while it is still the same document', async t => {
	const instance = await firefox.launch();
	t.after(() => instance.close());
	for (const change of ['none', 'reload', 'storage']) {
		const origin = 'https://fixture.test';
		const session = { id: 'chain', mode: 'qa', selectedTests: ['navigation'] };
		const jobs = [], profile = {}, clicks = [], loads = [], saved = [];
		const openPage = async () => {
			const page = await instance.newPage();
			await page.route('**/*', route => {
				const path = new URL(route.request().url()).pathname;
				const name = path.slice(1);
				const links = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf']
					.filter(label => label !== name).map(label => '<a href="/' + label + '">' + label + '</a>');
				return route.fulfill({ contentType: 'text/html', body: '<title>' + name + '</title><h1>' + name + '</h1><header>' + links.join(' ') + '</header>' });
			});
			return { page };
		};
		let current;
		const browser = { engine: 'firefox', openPage, interact: work => work(), inScope: url => new URL(url).origin === origin,
			activate: async link => { current = link.page(); clicks.push(await link.innerText()); await link.click(); },
			goto: (page, url) => { loads.push(url); return page.goto(url); }, settle: page => page.waitForLoadState('load') };
		const adapter = navigationAdapter({ browser, request: {}, parallelLinks: true,
			isSignInPage: async () => false, save: async (bytes, label, meta) => { saved.push(meta.checkId); return 'shot-' + saved.length; },
			deferNavigation: job => {
				const { selection } = job;
				const check = { id: selection.checkId, page: selection.sourceUrl, unit: 'navigation', state: 'inconclusive', navigation: selection };
				jobs.push({ ...job, profile, check });
			} });
		for (const name of ['Alpha', 'Bravo']) {
			const sourceUrl = origin + '/' + name;
			const { page } = await openPage();
			await page.goto(sourceUrl);
			await adapter({ runId: session.id, checkId: 'navigation:/' + name, sourceUrl, section: 'header' },
				{ page, deadline: Date.now() + 10000, signal: new AbortController().signal });
			await page.close();
		}
		await finishNavigation({ jobs, session, browser, parallel: 1, capacity: () => 1, deadline: Date.now() + 30000,
			takeMore: () => clicks.length < 2, update: async (_, snapshot) => {
				assert.ok(snapshot.artifactId);
				if (clicks.length === 1 && change === 'reload') await current.reload();
				if (clicks.length === 1 && change === 'storage') await current.evaluate(() => sessionStorage.setItem('id', 'test'));
			} });
		assert.deepEqual(loads, change === 'none' ? [origin + '/Alpha'] : [origin + '/Alpha', origin + '/Bravo']);
		assert.deepEqual(clicks, ['Bravo', 'Alpha']);
		assert.deepEqual(saved, ['navigation:/Alpha', 'navigation:/Bravo']);
	}
});
