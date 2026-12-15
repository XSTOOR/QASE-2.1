/**
 * Safety properties of the QA engine's browser layer. These guard the
 * read-only promise: a QA run must never write to the site under test
 * unless the owner explicitly authorized test writes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { blockedTelemetryCounter, createQaBrowser, secureEntryRedirect, VIEWPORTS } from './browser.js';

async function site() {
	const received = [];
	const server = http.createServer((request, response) => {
		let body = '';
		request.on('data', chunk => { body += chunk; });
		request.on('end', () => {
			received.push({ method: request.method, url: request.url, body });
			response.writeHead(200, { 'Content-Type': 'text/html' });
			response.end(`<!doctype html><title>t</title>
<form method="post" action="/submit"><input name="a" value="1"><button id="send">Send</button></form>
<button id="xhr" type="button" onclick="fetch('/api/save',{method:'POST',body:'x'})">Save</button>
<button id="gql" type="button" onclick="fetch('/graphql',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'{ items { id } }'})})">Load</button>
<a id="out" href="https://example.org/">Away</a>`);
		});
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return { url: `http://127.0.0.1:${server.address().port}/`, received, close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }) };
}

const ENV = { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' };

test('only exact third-party tracking requests are annotated after refusal', () => {
	// No network lookups or third-party requests are needed to test these URLs.
	const count = (url, { owner = 'https://fixture.test/', main = true, navigation = false,
		type = 'fetch', redirect = false, method = 'POST', kind = 'write_blocked' } = {}) => {
		const frame = { page: () => ({ url: () => owner, mainFrame: () => main ? frame : {} }) };
		return blockedTelemetryCounter({ url, kind, method, navigation }, {
			redirectedFrom: () => redirect, frame: () => frame, resourceType: () => type
		});
	};
	const url = 'https://www.google-analytics.com/g/collect?v=2';
	assert.equal(count(url), 'blockedAnalyticsPosts');
	assert.equal(count('https://www.google.com/g/collect'), 'blockedAnalyticsPosts');
	for (const other of ['http://www.google.com/g/collect', 'https://www.google.com/g/collect/other',
		'https://www.google.com.fixture.test/g/collect', 'https://fixture.test/g/collect', 'https://fixture.test/api/save']) {
		assert.equal(count(other), undefined);
	}
	for (const change of [{ kind: 'policy' }, { method: 'PUT' }, { main: false }, { navigation: true },
		{ type: 'xhr' }, { redirect: true }, { owner: 'https://google.com/' }, { owner: 'https://www.google-analytics.com./' }]) {
		assert.equal(count(url, change), undefined);
	}
	const pixel = 'https://www.facebook.com/tr/';
	assert.equal(count(pixel, { main: false, navigation: true }), 'blockedPixelPosts');
	assert.equal(count(pixel, { navigation: true }), undefined);
	assert.equal(count(pixel, { main: false, navigation: true, owner: 'https://facebook.com' }), undefined);
});

test('a public toggle in a separate context keeps its preference on reload without changing later page audits', async () => {
	const { url: origin, close } = await site();
	const browser = await createQaBrowser({ session: { targetUrl: origin, engine: 'chromium' }, env: ENV });
	try {
		const { page } = await browser.openPage(VIEWPORTS.desktop, { isolated: true });
		await page.goto(origin);
		await page.evaluate(() => localStorage.setItem('theme', 'dark'));
		await page.reload();
		assert.equal(await page.evaluate(() => localStorage.getItem('theme')), 'dark');
		const audit = await browser.openPage(VIEWPORTS.desktop);
		await audit.page.goto(origin);
		assert.equal(await audit.page.evaluate(() => localStorage.getItem('theme')), null);
	} finally { await browser.close(); await close(); }
});

test('public document loads queue in order, skip expired work and free slots on error', async () => {
	const targetUrl = 'http://127.0.0.1/';
	const browser = await createQaBrowser({ session: { targetUrl }, env: ENV, limitPageLoads: () => true });
	const started = [];
	let release;
	const barrier = new Promise(resolve => { release = resolve; });
	const load = (n, timeoutMs) => browser.goto({
		isClosed: () => n === 4,
		async goto() {
			started.push(n);
			await barrier;
			throw Error('fixture failed load');
		}
	}, targetUrl, {}, { timeoutMs });
	try {
		const pending = Promise.allSettled([load(1), load(2), load(3), load(4), load(5)]);
		await assert.rejects(load(6, 15), /navigation deadline/);
		assert.deepEqual(started, [1, 2, 3]);
		release();
		const results = await pending;
		assert.ok(results.every(result => result.status === 'rejected'));
		assert.match(results[3].reason.message, /Page closed/);
		assert.deepEqual(started, [1, 2, 3, 5]);
	} finally {
		release();
		await browser.close();
	}
});

test('an HTTPS entry redirect can select its exact www alias over TLS', () => {
	const entry = new URL('https://www.site.example/');
	assert.equal(secureEntryRedirect(entry, 'http://site.example/app?q=1').href, 'https://site.example/app?q=1');
	for (const destination of ['http://other.example/', 'https://site.example.evil.test/', 'https://user@site.example/', 'http://site.example:81/', 'ftp://site.example/']) {
		assert.equal(secureEntryRedirect(entry, destination), undefined);
	}
});

test('the page opened by discovery can be reopened from the canonical and historical addresses', async () => {
	const targetUrl = 'https://www.site.example/';
	const browser = await createQaBrowser({ session: { targetUrl }, env: { ...ENV, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: 'www.site.example,site.example' } });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		let lookups = 0;
		page.request.get = async (url, options) => {
			assert.equal(url, targetUrl);
			assert.equal(options.maxRedirects, 0);
			lookups++;
			return { status: () => 301, headers: () => ({ location: 'http://site.example/' }), dispose: async () => {} };
		};
		const visits = [];
		await page.route('**/*', route => {
			visits.push(route.request().url());
			return route.fulfill({ contentType: 'text/html', body: '<main>Canonical site</main>' });
		});
		await browser.goto(page, targetUrl, log);
		assert.equal(page.url(), 'https://site.example/');
		await browser.goto(page, page.url(), log);
		await browser.goto(page, 'http://site.example/about', log);
		assert.deepEqual(visits, ['https://site.example/', 'https://site.example/', 'https://site.example/about']);
		assert.equal(lookups, 1);
		assert.equal(browser.inScope(page.url()), true);
		assert.equal(browser.inScope('http://site.example/about'), false);
		assert.equal(browser.inScope('https://another.site.example/'), false);
	} finally { await browser.close(); }
});

test('interaction never sends writes, but GraphQL queries and page loads still work', { timeout: 60_000 }, async () => {
	const target = await site();
	const blocked = [];
	const browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: ENV, onBlocked: event => blocked.push(event) });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, target.url, log);
		const other = await browser.openPage(VIEWPORTS.desktop);
		await browser.interact(async () => {
			await page.click('#xhr');
			await page.click('#gql');
			await page.waitForTimeout(400);
			await page.click('#send');
			await page.waitForTimeout(600);
		});
		const writes = target.received.filter(request => request.method !== 'GET');
		assert.deepEqual(writes.map(request => request.url), ['/graphql'], 'only the read-only GraphQL query reached the server');
		assert.ok(blocked.some(event => event.kind === 'write_blocked' && event.url.endsWith('/api/save')));
		assert.ok(blocked.some(event => event.kind === 'write_blocked' && event.url.endsWith('/submit')));
		assert.equal(browser.blocked(page).write_blocked, 2);
		assert.equal(browser.blocked(other.page).write_blocked, 0);
		assert.equal(browser.blocked().write_blocked, 2);
		await page.setContent('<button id="same">OK</button>');
		await other.page.setContent('<button id="same" style="margin-left:300px">OK</button>');
		const first = await browser.aimPoint(page.locator('#same'));
		const second = await browser.aimPoint(other.page.locator('#same'));
		assert.ok(second.x - first.x > 290);
	} finally { await browser.close(); await target.close(); }
});

test('a form POST navigation is blocked even outside an interaction window', { timeout: 60_000 }, async () => {
	const target = await site();
	const browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: ENV });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, target.url, log);
		await page.evaluate(() => document.forms[0].submit());
		await page.waitForTimeout(800);
		assert.equal(target.received.filter(request => request.method === 'POST').length, 0);
	} finally { await browser.close(); await target.close(); }
});

test('the owner-authorized sign-in window permits exactly the bounded writes', { timeout: 60_000 }, async () => {
	const target = await site();
	const browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: ENV });
	try {
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, target.url, log);
		await browser.permitWritesFor(5000, async () => { await page.click('#send'); await page.waitForLoadState('load'); });
		assert.equal(target.received.filter(request => request.method === 'POST').length, 1);
		await browser.goto(page, target.url, log);
		await browser.interact(async () => { await page.click('#send'); await page.waitForTimeout(600); });
		assert.equal(target.received.filter(request => request.method === 'POST').length, 1, 'the window closes after the sign-in');
	} finally { await browser.close(); await target.close(); }
});

test('off-site navigation and private-network targets are blocked by policy', { timeout: 60_000 }, async () => {
	const target = await site();
	const blocked = [];
	let browser, strict;
	try {
		browser = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: ENV, onBlocked: event => blocked.push(event) });
		const { page, log } = await browser.openPage(VIEWPORTS.desktop);
		await browser.goto(page, target.url, log);
		await page.click('#out', { timeout: 5000 }).catch(() => {});
		await page.waitForTimeout(500);
		assert.ok(page.url().startsWith(target.url), `stays on the target page, not ${page.url()}`);
		assert.ok(blocked.some(event => event.kind === 'offsite_navigation'));
		strict = await createQaBrowser({ session: { targetUrl: target.url, engine: 'chromium' }, env: { ...process.env, NODE_ENV: 'production', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '' } });
		assert.equal(await strict.policyAllows(target.url, true), false, 'loopback targets are refused without an explicit allowance');
	} finally { await browser?.close(); await strict?.close(); await target.close(); }
});
